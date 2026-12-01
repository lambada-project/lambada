import { CognitoAuthorizer, LambdaAuthorizer } from "@pulumi/awsx/classic/apigateway";
import { DatabaseResult } from "./database";
import { SecretsResult, SecurityResult } from "./security";
import { MessagingResult } from "./messaging";
import { NotificationResult } from "./notifications";
import { EmbroideryEnvironmentVariables } from ".";
import { QueuesResult } from "./queue";
import { BucketsResult } from "./buckets";
import { CustomResult } from "./custom";
import { ApisResult } from "./apis";
import type { LogsResult } from "./logs";
import { LambdaOptions } from "./lambdas";
import { BundleSource } from "./lambdas/bundles";
import type { LambadaVpcsRef } from "./lambdas/options";
import { Input } from '@pulumi/pulumi'
import { PoolsResult } from "./auth/pools";
import type { Authorization } from "./auth/authorizers";
import { LambadaDiagnostics } from "./resources/diagnostics";
import type { EnvironmentPool } from "./resources/grants";

export type LambadaResources = {
    projectName: string
    api?: {
        apiPath: string,
        auth?: {
            /** @deprecated Has no effect: an endpoint that does not opt out runs the stack's authorizers, if any. */
            useAuthorizers?: boolean,
            useApiKey?: boolean
        },
        cors?: {
            origins: string[]
            headers: string[]
        }
        lambdaOptions?: LambdaOptions
    },
    /** What every endpoint runs in a stack still using `auth.lambdaAuthorizers` or `authorizerPools`. */
    authorizers: (CognitoAuthorizer | LambdaAuthorizer)[]
    /** Present when the stack declares `auth.authorizers`, which endpoints then select from by name. */
    authorization?: Authorization
    messaging?: MessagingResult
    queues?: QueuesResult
    notifications?: NotificationResult
    databases?: DatabaseResult
    buckets?: BucketsResult
    /** The resources of `customRef`, granted through `resources.custom`. */
    custom?: CustomResult
    /** The APIs of `apisRef`, whose signed routes `resources.api` grants. */
    apis?: ApisResult
    logs?: LogsResult
    environment: string
    kmsKeys?: SecurityResult
    /** The pool a function picks from by declaring `resources.envVar`. */
    environmentVariables: EnvironmentPool
    /** Published to every function, declared or not. */
    globalEnvironmentVariables?: EmbroideryEnvironmentVariables
    /** Collects every name the stack cannot resolve, so `preflight` reports them all at once. */
    diagnostics?: LambadaDiagnostics
    secrets?: SecretsResult
    pools?: PoolsResult
    bundles?: BundleSource
    /** The VPCs of `vpcsRef`, which a function selects by name with `lambdaOptions.vpc`. */
    vpcs?: LambadaVpcsRef
    globalTags?: Input<{ [key: string]: Input<string> }>
}
