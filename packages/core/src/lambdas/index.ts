import * as pulumi from '@pulumi/pulumi'
import * as aws from "@pulumi/aws";
import { Context, Runtime } from '@pulumi/aws/lambda';
import { Input } from "@pulumi/pulumi";

import { PolicyDocument, PolicyStatement } from "@pulumi/aws/iam";
import { DatabaseResultItem } from '../database';
//import { MessagingResultItem } from '../messaging';
import { SecretResultItem, SecurityResultItem } from '../security';
import { MessagingResultItem } from '../messaging';
import { NotificationResult } from '../notifications';
import { EmbroideryEnvironmentVariables } from '..';
import { enums } from '@pulumi/aws/types';
import { QueueResultItem } from '../queue';
import { BucketResultItem } from '../buckets';
import { lift, lift2 } from '../inputs';
import type { LogsResult, RetentionDays } from '../logs';
import { PoolResultItem } from '../auth/pools';
import type { CustomResultItem } from '../custom';
import { ApisResultItem, grantedRouteArns } from '../apis';
//import { NotificationResult, NotificationResultItem } from '../notifications';

export const lambdaAssumeRole: PolicyDocument = {
    Version: "2012-10-17",
    Statement: [
        {
            Action: ["sts:AssumeRole"],
            Principal: {
                Service: "lambda.amazonaws.com"
            },
            Effect: "Allow",
        }
    ]
}

export const logsStatement: PolicyStatement = {
    Effect: "Allow",
    "Action": [
        "logs:CreateLogGroup",
        "logs:CreateLogStream",
        "logs:PutLogEvents"
    ],
    "Resource": "arn:aws:logs:*:*:*"
};

// Lambda manages a function's network interfaces with its role, and requires these on every resource.
const VPCAccessExecutionStatement: PolicyStatement = {
    "Effect": "Allow",
    "Action": [
        "ec2:CreateNetworkInterface",
        "ec2:DescribeNetworkInterfaces",
        "ec2:DescribeSubnets",
        "ec2:DeleteNetworkInterface",
        "ec2:AssignPrivateIpAddresses",
        "ec2:UnassignPrivateIpAddresses"
    ],
    "Resource": "*"
}

// Lambda marks the calls a function's code makes with lambda:SourceFunctionArn, and not its own
// calls for network interfaces, so this leaves the function's code none of VPCAccessExecutionStatement.
const VPCAccessDeniedToCode: PolicyStatement = {
    "Effect": "Deny",
    "Action": [
        "ec2:CreateNetworkInterface",
        "ec2:DeleteNetworkInterface",
        "ec2:DescribeNetworkInterfaces",
        "ec2:DescribeSubnets",
        "ec2:DetachNetworkInterface",
        "ec2:AssignPrivateIpAddresses",
        "ec2:UnassignPrivateIpAddresses"
    ],
    "Resource": "*",
    "Condition": { "Null": { "lambda:SourceFunctionArn": "false" } }
}

// IAM supports no resource for these actions.
const AWSXRayDaemonWriteAccess: PolicyStatement = {
    "Effect": "Allow",
    "Action": [
        "xray:PutTraceSegments",
        "xray:PutTelemetryRecords",
        "xray:GetSamplingRules",
        "xray:GetSamplingTargets",
        "xray:GetSamplingStatisticSummaries"
    ],
    "Resource": "*"
}


export type LambdaFolder = {
    /**
     * Handler directory location
     */
    functionFolder: string
    /**
     * File.Export
     */
    handler: string
}

export type LambdaOptions = {
    /**
    * Amount of memory in MB your Lambda Function can use at runtime. Defaults to `128`. See [Limits](https://docs.aws.amazon.com/lambda/latest/dg/limits.html)
    */
    memorySize?: number

    /**
     *  Timeout in minutes 
     * */
    timeout?: pulumi.Input<number>

    /**
     * Runtime as per AWS documentation
     */
    runtime?: Runtime

    /**
     * OS Runtime Architecture as per AWS documentation
     */
    architecture?: "x8664" | "arm64"

    /**
     * The amount of reserved concurrent executions for this lambda function. A value of `0` disables lambda from being triggered and `-1` removes any concurrency limitations. Defaults to Unreserved Concurrency Limits `-1`. See [Managing Concurrency](https://docs.aws.amazon.com/lambda/latest/dg/concurrent-executions.html) 
     * */
    reservedConcurrentExecutions?: number

    /**
     * VPC configuration associated with your Lambda function. See [VPC Configuration](https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc.html)
     * */
    vpcConfig?: Input<FunctionVpcConfig>

    /**
     * The VPC to run in, by the name `run()` declares it under in `vpcsRef`: a definition is bundled into
     * the Lambda, so it cannot hold the subnets and security groups themselves. `false` runs outside any
     * VPC, whatever the defaults say. It is one setting with `vpcConfig`, so the two are not set together,
     * and a function setting either one overrides the defaults' VPC whole.
     */
    vpc?: string | false

    /**
     * Set to false to send the response right away and not wait for the event loop to be empty
     *
     * @deprecated Node 24 removed it and never waits for the event loop; it only takes effect on a
     * `runtime` of Node 22 or older.
     */
    callbackWaitsForEmptyEventLoop?: boolean

    /**
     * Layers to add to the lambda
     */
    //layers?: aws.lambda.LayerVersion[]
    layers?: pulumi.Input<pulumi.Input<string>[]> | undefined

    /**
     * Enables XRay access from this lambda
     */
    enableXRay?: pulumi.Input<boolean>

    /** Read only when the stack declares `logs`. */
    logRetention?: { days: RetentionDays }
}

/** What one granted resource costs in IAM and in environment. */
export const resourceStatements = (
    access: LambdaResource,
    functionName: string,
    environment: string
): { statements: aws.iam.PolicyStatement[], envVars: Record<string, pulumi.Input<string>> } => {
    if (access.access.length === 0) {
        throw new Error(`Resource on ${functionName} has zero access request`)
    }
    if (access.bucket?.prefix !== undefined) return prefixStatements(access.bucket, access.access, functionName)
    const { resource, envVars } = grantedResource(access, functionName, environment)
    const actions = access.api ? ['execute-api:Invoke'] : access.access

    return { statements: [{ Action: actions, Resource: resource, Effect: 'Allow' }], envVars }
}

const grantedResource = (
    access: LambdaResource,
    functionName: string,
    environment: string
): { resource: aws.iam.PolicyStatement['Resource'], envVars: Record<string, pulumi.Input<string>> } => {
    if (access.table) {
        const { table } = access
        // IAM applies each action only to the resource types it supports.
        const arns: pulumi.Input<string>[] = [table.ref.arn]
        if (table.definition.indexes?.length && access.access.some(onIndex))
            arns.push(pulumi.interpolate`${table.ref.arn}/index/*`)
        if (table.streamEnabled && access.access.some(onStream))
            arns.push(table.ref.streamArn)

        return { resource: arns, envVars: { [table.definition.envKeyName]: table.ref.name } }
    }
    if (access.bucket) {
        // S3 calls address a bucket by name, and object actions are on `${arn}/*`, not the bucket.
        const { awsS3Bucket } = access.bucket
        return { resource: [awsS3Bucket.arn, pulumi.interpolate`${awsS3Bucket.arn}/*`], envVars: bucketVariables(access.bucket) }
    }
    if (access.topic) {
        //PubSub connections need the topic ARN to talk to SNS
        return { resource: access.topic.ref.arn, envVars: { [access.topic.envKeyName]: access.topic.ref.arn } }
    }
    if (access.queue) {
        const { queue } = access
        return { resource: queue.ref.arn, envVars: { [queue.envKeyName]: queue.ref.url ?? queue.awsQueue.url } }
    }
    if (access.notification) {
        if (!access.notification.gcm) throw new Error('other notification system than GCM is not implemented')
        return { resource: access.notification.gcm.application.arn, envVars: {} }
    }
    if (access.secret) {
        // A secretsmanager call addresses a secret by name; the policy needs its ARN.
        const { secret } = access
        return { resource: secret.awsSecret.arn, envVars: { [secret.definition.envKeyName]: secret.awsSecret.name } }
    }
    if (access.kmsKey) {
        const { definition, awsKmsKey } = access.kmsKey
        return { resource: awsKmsKey.arn, envVars: definition ? { [definition.envKeyName]: awsKmsKey.arn } : {} }
    }
    if (access.pool) {
        //Cognito calls need the pool id to address the pool
        return { resource: access.pool.ref.arn, envVars: { [access.pool.envKeyName]: access.pool.ref.id } }
    }
    if (access.api) {
        const granted = access.api
        return {
            resource: granted.api.apply(api => grantedRouteArns(functionName, granted.key, api, access.access)),
            envVars: { [granted.envKeyName]: granted.api.url },
        }
    }
    if (access.custom) {
        return { resource: access.custom.resources, envVars: access.custom.environment }
    }
    if (access.arn) {
        return { resource: access.arn, envVars: {} }
    }
    throw functionName + '-' + environment + ': Access must have the resource, eg. topic, table, messaging, etc. ' + JSON.stringify(access);
}

const bucketVariables = ({ awsS3Bucket, envKeyName, cdn }: BucketResultItem): Record<string, pulumi.Input<string>> => ({
    [envKeyName]: awsS3Bucket.bucket,
    ...(cdn?.envKeyName && { [cdn.envKeyName]: cdn.distribution.domainName }),
})

/** Bucket actions S3 narrows to a prefix through the `s3:prefix` condition key. */
const PREFIX_LISTS = ['ListBucket', 'ListBucketVersions', 'ListBucketMultipartUploads']

/** The actions S3 authorizes on an object, the only resource a prefix names. */
const onObject = (action: string) =>
    (/object/i.test(action) && !/bucket/i.test(action)) || ['s3:abortmultipartupload', 's3:listmultipartuploadparts'].includes(actionName(action))

/**
 * A prefix grants its objects, and the listings that S3 narrows to it. Any other bucket action would
 * apply to the whole bucket, so naming one is refused: grant the bucket for it.
 */
const prefixStatements = (bucket: BucketResultItem, access: LambdaResourceAccessItem[], functionName: string) => {
    const { awsS3Bucket, prefix } = bucket
    const lists = access.filter(action => PREFIX_LISTS.some(name => matchesAction(action, `s3:${name}`)))
    const whole = access.filter(action => !/[*?]/.test(action) && !onObject(action) && !lists.includes(action))
    if (whole.length) {
        throw new Error(
            `${functionName}: grants the prefix '${prefix}' ${whole.join(', ')}, which S3 applies to the whole ` +
            `bucket. Grant the bucket for ${whole.length > 1 ? 'them' : 'it'}.`
        )
    }
    const objects = access.filter(action => /[*?]/.test(action) || !lists.includes(action))
    const statements: aws.iam.PolicyStatement[] = objects.length
        ? [{ Effect: 'Allow', Action: objects, Resource: pulumi.interpolate`${awsS3Bucket.arn}/${prefix}*` }]
        : []
    if (lists.length) {
        statements.push({ Effect: 'Allow', Action: lists, Resource: awsS3Bucket.arn, Condition: { StringLike: { 's3:prefix': [`${prefix}*`] } } })
    }
    return { statements, envVars: bucketVariables(bucket) }
}

/**
 * Pulumi's `Callback` without its third, `callback` parameter: Node 24 refuses to run a handler that
 * declares one, so a callback-style handler has to fail the build rather than the first invocation.
 */
export type LambdaHandler<E, R> = (event: E, context: Context) => Promise<R> | void

export const tableKeyStatements = (tables: { name: string, kmsKeyArn: string }[]): PolicyStatement[] => {
    const tablesByKey = new Map<string, string[]>()
    for (const { name, kmsKeyArn } of tables) {
        if (kmsKeyArn) tablesByKey.set(kmsKeyArn, [...(tablesByKey.get(kmsKeyArn) ?? []), name])
    }
    return [...tablesByKey].map(([key, names]) => ({
        Effect: 'Allow',
        Action: ['kms:Decrypt'],
        Resource: key,
        Condition: {
            StringLike: { 'kms:ViaService': 'dynamodb.*.amazonaws.com' },
            StringEquals: { 'kms:EncryptionContext:aws:dynamodb:tableName': names },
        },
    }))
}

export type LambdaArgs<E, R> = {
    name: string
    environment: string
    definition: LambdaHandler<E, R> | LambdaFolder
    policyStatements?: aws.iam.PolicyStatement[]
    environmentVariables?: EmbroideryEnvironmentVariables
    resources?: LambdaResource[]
    /** Used as given, in place of the role its grants would build. */
    role?: aws.iam.Role
    options?: LambdaOptions
    description?: string
    tags?: pulumi.Input<{ [key: string]: pulumi.Input<string> }>
    logs?: LogsResult
}

export const createLambda = <E, R>({
    name,
    environment,
    definition,
    policyStatements = [],
    environmentVariables = {},
    resources = [],
    role,
    options,
    description = `${name}-${environment}`,
    tags,
    logs,
}: LambdaArgs<E, R>): aws.lambda.EventHandler<E, R> => {
    const granted = [...policyStatements]

    var envVarsFromResources: EmbroideryEnvironmentVariables = {}
    for (let i = 0; i < resources.length; i++) {
        const resolved = resourceStatements(resources[i], name, environment)

        granted.push(...resolved.statements)
        Object.assign(envVarsFromResources, resolved.envVars)
    }

    if (options?.vpcConfig) {
        granted.push(VPCAccessExecutionStatement, VPCAccessDeniedToCode)
    }

    // enableXRay may be an Input, and an Input tested directly is an object: `false` would read as
    // true. The statement is added where the value is known, so the document becomes an Output.
    const tables = pulumi.all(resources.flatMap(r => r.table ? [r.table.ref] : []))
    const statements = lift2(options?.enableXRay ?? false, tables, (enabled, refs) =>
        [...granted, ...tableKeyStatements(refs), ...(enabled ? [AWSXRayDaemonWriteAccess] : [])])

    const roleArn = role?.arn ??
        roleFor(name, environment, statements, grantsKey(environment, policyStatements, resources, options))

    const variables = {
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
        ...envVarsFromResources,
        ...environmentVariables
    }

    //NOTE: for some reason, it cannot be a empty object, so we need to see how many keys the object has, if zero then pass undefined
    const hasKeys = Object.keys(variables).length > 0
    const functionEnvironment = hasKeys ? {
        variables
    } : undefined

    // TODO: This should be exposed per lambda and as global defaults
    const memorySize = options?.memorySize ?? 512
    const timeout = options?.timeout ?? 90
    const reservedConcurrentExecutions = options?.reservedConcurrentExecutions ?? -1
    const runtime = options?.runtime ?? aws.lambda.Runtime.NodeJS24dX
    const architectures = options?.architecture ? [options?.architecture] : undefined
    const layers = options?.layers

    const _vpcConfig = options?.vpcConfig ?? {
        securityGroupIds: [],
        subnetIds: []
    }

    const logGroup = logs && new aws.cloudwatch.LogGroup(`${name}-${environment}-logs`, {
        name: `${logs.prefix}/${name}-${environment}`,
        retentionInDays: (options?.logRetention ?? logs.retention)?.days,
        tags,
    })
    const loggingConfig = logGroup ? { logFormat: 'Text', logGroup: logGroup.name } : undefined

    if (typeof definition === 'function') {
        const callbackDefinition = definition as LambdaHandler<E, R>
        return new aws.lambda.CallbackFunction(`${name}-${environment}`, {
            callback: callbackDefinition,
            role: roleArn,
            description: description,
            environment: functionEnvironment,
            memorySize: memorySize,
            timeout: timeout,
            reservedConcurrentExecutions: reservedConcurrentExecutions,
            runtime: runtime,
            architectures: architectures,
            vpcConfig: _vpcConfig,
            tags: tags,
            layers: layers,
            loggingConfig: loggingConfig
        })
    }
    else if ((definition as LambdaFolder).functionFolder) {
        const handlerInfo = (definition as LambdaFolder)

        return new aws.lambda.Function(`${name}-${environment}`, {
            runtime: runtime,
            architectures: architectures,
            description: description,
            code: new pulumi.asset.AssetArchive({
                ".": new pulumi.asset.FileArchive(
                    handlerInfo.functionFolder
                    //`./auth/lambdas/src/dist`
                ),
            }),
            memorySize: memorySize,
            //code: new pulumi.asset.FileAsset('./auth/lambdas/postConfirmation.js'),
            timeout: timeout,
            //THE CONTENT OF DIST 1:1 
            handler: handlerInfo.handler, //"./auth/lambdas/src/index.main",
            role: roleArn,
            layers: layers,
            environment: functionEnvironment, // TODO:
            reservedConcurrentExecutions: reservedConcurrentExecutions,
            vpcConfig: _vpcConfig,
            tags: tags,
            loggingConfig: loggingConfig
        });
    }
    else {
        pulumi.log.error(`Invalid lambda definition: ${JSON.stringify(definition)}`)
        throw Error('Invalid lambda definition. I can only be a callback or te location of the folder to deploy')
    }
}

type ResolvedStatement = pulumi.Unwrap<aws.iam.PolicyStatement>

const canonical = <T>(value: T): T =>
    Array.isArray(value) ? value.map(canonical).sort() as T
        : value !== null && typeof value === 'object'
            ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical((value as any)[k])])) as T
            : value

/** IAM ignores case in action names. */
const actionName = (action: string) => action.toLowerCase()

const lowerActions = (s: ResolvedStatement): ResolvedStatement => ({
    ...s,
    ...(s.Action !== undefined && { Action: [s.Action].flat().map(actionName) }),
    ...(s.NotAction !== undefined && { NotAction: [s.NotAction].flat().map(actionName) }),
})

const withResources = (statement: ResolvedStatement, resources: Iterable<string>): ResolvedStatement => {
    const list = [...resources]
    return canonical(list.length === 0 ? statement : { ...statement, Resource: list.length === 1 ? list[0] : list })
}

export const mergeStatements = (statements: ResolvedStatement[]): ResolvedStatement[] => {
    const grantsByContext = new Map<string, { context: ResolvedStatement, actionsByResource: Map<string, Set<string>> }>()
    const unpaired = new Map<string, { statement: ResolvedStatement, resources: Set<string> }>()

    for (const s of statements) {
        const { Action, Resource, ...context } = canonical(lowerActions(s))

        if (Action !== undefined && Resource !== undefined) {
            const key = JSON.stringify(context)
            const group = grantsByContext.get(key) ?? { context, actionsByResource: new Map() }
            for (const resource of [Resource].flat()) {
                const actions = group.actionsByResource.get(resource) ?? new Set()
                for (const action of [Action].flat()) actions.add(action)
                group.actionsByResource.set(resource, actions)
            }
            grantsByContext.set(key, group)
        } else {
            // NotAction and NotResource do not state (action, resource) pairs.
            const statement = canonical({ ...context, ...(Action !== undefined && { Action }) })
            const key = JSON.stringify(statement)
            const group = unpaired.get(key) ?? { statement, resources: new Set() }
            for (const resource of [Resource ?? []].flat()) group.resources.add(resource)
            unpaired.set(key, group)
        }
    }

    const merged = [...unpaired.values()].map(({ statement, resources }) => withResources(statement, resources))

    for (const { context, actionsByResource } of grantsByContext.values()) {
        const byActions = new Map<string, { Action: string[], resources: string[] }>()
        for (const [resource, set] of actionsByResource) {
            const Action = canonical([...set])
            const key = JSON.stringify(Action)
            const group = byActions.get(key) ?? { Action, resources: [] }
            group.resources.push(resource)
            byActions.set(key, group)
        }
        for (const { Action, resources } of byActions.values()) merged.push(withResources({ ...context, Action }, resources))
    }

    return merged.map(s => [JSON.stringify(s), s] as const).sort(([a], [b]) => a < b ? -1 : 1).map(([, s]) => s)
}

const sharedRoles = new Map<string, { arn: pulumi.Output<string>, document: pulumi.Output<PolicyDocument> }>()
const identities = new WeakMap<object, number>()
let nextIdentity = 0

const identity = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return JSON.stringify(value)
    if (!identities.has(value)) identities.set(value, nextIdentity++)
    return identities.get(value)
}

/** Lambdas with equal keys grant the same; undefined when that is known only at deploy. */
const grantsKey = (
    environment: string,
    callerStatements: aws.iam.PolicyStatement[],
    resources: LambdaResource[],
    options?: LambdaOptions
) => {
    const xray = options?.enableXRay ?? false
    if (callerStatements.length || typeof xray !== 'boolean') return undefined

    const grants = resources.map(({ access, ...resource }) => {
        const [kind, value] = Object.entries(resource).find(([, v]) => v !== undefined) ?? []
        // A route's path is case-sensitive, unlike an action.
        return JSON.stringify([kind, identity(value), (kind === 'api' ? [...access] : access.map(actionName)).sort()])
    })
    return JSON.stringify([environment, Boolean(options?.vpcConfig), xray, grants.sort()])
}

const roleFor = (
    name: string,
    environment: string,
    statements: pulumi.Output<aws.iam.PolicyStatement[]>,
    key: string | undefined
): pulumi.Input<string> => {
    const dashed = dashedName(name, environment)
    const document = lift(statements, documentOf)
    if (key === undefined) return createRole(dashed, document).arn

    const shared = sharedRoles.get(key)
    if (shared) {
        return pulumi.all([shared.arn, shared.document, document]).apply(([arn, theirs, mine]) =>
            sameGrants(`${name}-${environment}`, theirs, mine, arn))
    }

    const { arn } = createRole(dashed, document)
    sharedRoles.set(key, { arn, document })
    return arn
}

export const sameGrants = (functionName: string, theirs: PolicyDocument, mine: PolicyDocument, roleArn: string) => {
    if (JSON.stringify(theirs) !== JSON.stringify(mine)) throw new Error(`${functionName} shares a role whose policy grants other than its own`)
    return roleArn
}

export const MANAGED_POLICY_LIMIT = 6144

const grantsOf = (statements: ResolvedStatement[]): PolicyDocument =>
    ({ Version: "2012-10-17", Statement: mergeStatements(statements) })

/** A lambada function's own role: what it was granted, and the logs every function writes. */
const documentOf = (statements: ResolvedStatement[]): PolicyDocument =>
    ({ Version: "2012-10-17", Statement: [logsStatement, ...mergeStatements(statements)] })

export const policyDocument = (policyName: string, statements: ResolvedStatement[]) =>
    withinLimit(policyName, documentOf(statements))

/** What was granted and nothing else, for a role lambada does not build and so does not know the needs of. */
export const grantsPolicyDocument = (policyName: string, statements: ResolvedStatement[]) =>
    withinLimit(policyName, grantsOf(statements))

const withinLimit = (policyName: string, document: PolicyDocument): PolicyDocument => {
    const size = JSON.stringify(document).length

    if (size > MANAGED_POLICY_LIMIT) {
        throw new Error(`${policyName} is ${size} characters, and IAM allows ${MANAGED_POLICY_LIMIT} in a managed policy`)
    }
    return document
}

const dashedName = (name: string, environment: string) =>
    `${name.replace(/[A-Z]/g, m => "-" + m.toLowerCase()).replace(/^-/, '')}-${environment}`

/** @deprecated createLambda chooses and builds a lambda's role; nothing in lambada calls this. */
export const createLambdaRoleAndPolicies = (
    name: string,
    environment: string,
    policyStatements: pulumi.Input<aws.iam.PolicyStatement[]>
) => {
    return createRole(dashedName(name, environment), lift(policyStatements ?? [], documentOf)).role
}

const createRole = (dashedNamed: string, document: pulumi.Output<PolicyDocument>) => {
    const policyName = `${dashedNamed}-policy`
    const role = new aws.iam.Role(`${dashedNamed}-role`, {
        name: `${dashedNamed}-role`,
        assumeRolePolicy: lambdaAssumeRole,
    })
    const policy = new aws.iam.Policy(policyName, {
        name: policyName,
        path: "/",
        policy: document.apply(d => withinLimit(policyName, d))
    })

    const attachment = new aws.iam.RolePolicyAttachment(`${dashedNamed}-policy-attachment`, {
        policyArn: policy.arn,
        role: role
    })

    // Lambda checks the role's permissions when it creates the function, so the function takes an
    // ARN that resolves only once the policy is attached, not when the bare role exists.
    return { role, arn: pulumi.all([role.arn, attachment.id]).apply(([arn]) => arn) }
}

// export type EnvironmentVariables = pulumi.Input<{
//     [key: string]: pulumi.Input<string>
// }> | undefined



export type LambdaResourceAccessItem = string

export type DynamoDbAccess = `dynamodb:${string}`

const INDEX_ACTIONS = ['Query', 'Scan', 'PartiQLSelect', 'SearchVectors', 'DescribeContributorInsights', 'UpdateContributorInsights']

/** No `ListStreams`: IAM scopes it to `*`. */
const STREAM_ACTIONS = [
    'DescribeStream', 'GetRecords', 'GetShardIterator', 'DeleteResourcePolicy', 'GetResourcePolicy',
    'PutResourcePolicy', 'ListTagsOfResource', 'TagResource', 'UntagResource',
]

const matchesAction = (pattern: string, action: string) => {
    const glob = actionName(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
    return new RegExp(`^${glob}$`).test(actionName(action))
}

const onIndex = (pattern: LambdaResourceAccessItem) =>
    INDEX_ACTIONS.some(name => matchesAction(pattern, `dynamodb:${name}`))

const onStream = (pattern: LambdaResourceAccessItem) =>
    STREAM_ACTIONS.some(name => matchesAction(pattern, `dynamodb:${name}`))

export type SNSAccess = `sns:${string}`
export type SQSAccess = `sqs:${string}`
export type SecretAccess = `secretsmanager:${string}`
export type KmsAccess = `kms:${string}`
export type CognitoAccess = `cognito-idp:${string}`
export type S3Access = `s3:${string}`

export class LambdaResourceAccess {
    public static DynamoDbGetItem = "dynamodb:GetItem" as const
    public static DynamoDbGetAsterisk = "dynamodb:Get*" as const
    public static DynamoDbScan = "dynamodb:Scan" as const
    public static DynamoDbQuery = "dynamodb:Query" as const
    public static DynamoDbUpdateItem = "dynamodb:UpdateItem" as const
    public static DynamoDbDeleteItem = "dynamodb:DeleteItem" as const
    public static DynamoDbPutItem = "dynamodb:PutItem" as const
    public static SNSPublish = "sns:Publish" as const
}

export type LambdaDynamoDbResource = {
    table?: DatabaseResultItem
    bucket?: BucketResultItem
    topic?: MessagingResultItem
    queue?: QueueResultItem
    notification?: NotificationResult
    kmsKey?: SecurityResultItem
    secret?: SecretResultItem
    pool?: PoolResultItem
    custom?: CustomResultItem
    /** Its access lists routes, which the one action `execute-api:Invoke` is granted on. */
    api?: ApisResultItem
    arn?: Input<string> | Input<Input<string>[]>
    access: LambdaResourceAccessItem[]
}

export type LambdaResource = LambdaDynamoDbResource

export type FunctionVpcConfig = {
    /**
     * List of security group IDs associated with the Lambda function.
     */
    securityGroupIds: pulumi.Input<pulumi.Input<string>[]>;
    /**
     * List of subnet IDs associated with the Lambda function.
     */
    subnetIds: pulumi.Input<pulumi.Input<string>[]>;
}
