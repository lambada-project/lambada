import { beforeAll, describe, expect, test } from 'bun:test'
import * as pulumi from '@pulumi/pulumi'
import { LambadaRunArguments, run } from '..'
import { layerOptions, mergeOptions, missingVpc, resolveLambdaOptions } from './options'
import type { LambdaOptions } from '.'

const built: { name: string, type: string, inputs: any }[] = []

pulumi.runtime.setMocks({
    newResource: (args: pulumi.runtime.MockResourceArgs) => {
        built.push({ name: args.name, type: args.type, inputs: args.inputs })
        return { id: `${args.name}-id`, state: { ...args.inputs, arn: `arn:${args.name}`, invokeArn: `invoke:${args.name}`, url: `https://${args.name}` } }
    },
    call: () => ({}),
})

const settled = <T>(o: pulumi.Input<T>): Promise<T> =>
    (pulumi.output(o) as unknown as { promise(): Promise<T> }).promise()

const main = { subnetIds: ['subnet-main'], securityGroupIds: ['sg-main'] }
const edge = { subnetIds: ['subnet-edge'], securityGroupIds: ['sg-edge'] }
const own = { subnetIds: ['subnet-own'], securityGroupIds: ['sg-own'] }
const vpcsRef = { main, edge }

const resolve = (defaults: LambdaOptions | undefined, ...options: (LambdaOptions | undefined)[]) =>
    resolveLambdaOptions({ vpcs: vpcsRef, api: { apiPath: '/api', lambdaOptions: defaults } }, 'getPet', ...options)

describe("a function's vpc", () => {
    test('becomes the vpcConfig vpcsRef holds under its name, and is not passed on itself', () => {
        expect(resolve(undefined, { vpc: 'main', memorySize: 1024 })).toEqual({ memorySize: 1024, vpcConfig: main })
    })

    test("comes from the defaults when the function sets no VPC, by either name or vpcConfig", () => {
        expect(resolve({ vpc: 'main', timeout: 30 }, { memorySize: 1024 })).toEqual({ timeout: 30, memorySize: 1024, vpcConfig: main })
        expect(resolve({ vpcConfig: own }, {})).toEqual({ vpcConfig: own })
    })

    test("false runs outside the defaults' VPC, by name or by vpcConfig", () => {
        expect(resolve({ vpc: 'main', timeout: 30 }, { vpc: false })).toEqual({ timeout: 30 })
        expect(resolve({ vpcConfig: own }, { vpc: false })).toEqual({})
    })

    test("a function's vpcConfig overrides the defaults' vpc, and its vpc the defaults' vpcConfig", () => {
        expect(resolve({ vpc: 'main' }, { vpcConfig: own })).toEqual({ vpcConfig: own })
        expect(resolve({ vpcConfig: own }, { vpc: 'edge' })).toEqual({ vpcConfig: edge })
    })

    test('the most specific options that set a VPC decide it, over a caller and the defaults', () => {
        expect(resolve({ vpc: 'main' }, undefined, { vpc: 'edge' })).toEqual({ vpcConfig: edge })
        expect(resolve({ vpc: 'main' }, { vpc: false }, { vpc: 'edge' })).toEqual({})
    })

    test('leaves options without a VPC as they merged before', () => {
        expect(layerOptions({ memorySize: 1024, timeout: undefined }, { memorySize: 256, timeout: 30 }))
            .toEqual({ memorySize: 1024, timeout: 30 })
    })

    test("merged by mergeOptions, overrides the defaults' vpcConfig whole", () => {
        expect(mergeOptions({ vpc: false }, { vpcConfig: own, timeout: 30 })).toEqual({ vpc: false, timeout: 30 })
        expect(mergeOptions({ vpc: 'main' }, { vpcConfig: own })).toEqual({ vpc: 'main' })
        expect(() => resolveLambdaOptions({ vpcs: vpcsRef }, 'getPet', mergeOptions({ vpc: false }, { vpcConfig: own }))).not.toThrow()
    })

    test('is refused when vpcsRef does not declare it, naming the function, the vpc and what is declared', () => {
        expect(() => resolve(undefined, { vpc: 'mian' }))
            .toThrow("getPet: runs in vpc 'mian', which vpcsRef does not declare. The stack has: main, edge.")
        expect(() => resolveLambdaOptions({}, 'getPet', { vpc: 'main' }))
            .toThrow("getPet: runs in vpc 'main', which vpcsRef does not declare. The stack has: none.")
    })

    test.each(['constructor', '__proto__'])('is refused as %p, which vpcsRef only inherits', name => {
        expect(missingVpc({ vpcs: vpcsRef }, 'getPet', { vpc: name }))
            .toEqual([{ functionName: 'getPet', kind: 'vpc', name, available: ['main', 'edge'] }])
        expect(() => resolve(undefined, { vpc: name }))
            .toThrow(`getPet: runs in vpc '${name}', which vpcsRef does not declare. The stack has: main, edge.`)
    })

    test("is not refused for a defaults' name the function overrides", () => {
        expect(resolve({ vpc: 'mian' }, { vpc: false })).toEqual({})
    })

    test('is refused beside a vpcConfig in the same options', () => {
        expect(() => resolve(undefined, { vpc: 'main', vpcConfig: own }))
            .toThrow('getPet: sets both vpc and vpcConfig in its lambda options, which are one setting. Keep one.')
        expect(() => resolve({ vpc: 'main', vpcConfig: own }, { vpc: false }))
            .toThrow('(stack default): sets both vpc and vpcConfig')
    })
})

const bundle = { functionFolder: '.', handler: 'index.main' }
const settle = () => new Promise(resolve => setTimeout(resolve, 100))

const stack = async (environment: string, args: Partial<LambadaRunArguments>) => {
    run('proj', environment, {
        bundles: () => bundle,
        vpcsRef,
        messages: { events: { name: 'events', envKeyName: 'EVENTS' } },
        queues: { jobs: { name: 'jobs', envKeyName: 'JOBS' } },
        ...args,
    } as LambadaRunArguments)
    await settle()
}

const functionOf = (environment: string, name: string) =>
    built.find(r => r.type === 'aws:lambda/function:Function' && r.name === `${name}-${environment}`)!.inputs

/** The managed policy of the role the function runs as, which a function granting the same may share. */
const policyOf = (environment: string, name: string): string => {
    const role = String(functionOf(environment, name).role).replace(/^arn:/, '')
    const policy = built.find(r => r.type === 'aws:iam/policy:Policy' && r.name === role.replace(/-role$/, '-policy'))!.inputs.policy
    return typeof policy === 'string' ? policy : JSON.stringify(policy)
}

// IAM ignores case in action names, so lambada writes them in lower case.
const networkInterfaces = 'ec2:createnetworkinterface'

describe('every kind of function runs in the vpc it names', () => {
    const functions = {
        api: {
            endpointDefinitions: [{ name: 'getPet', path: '/pets', method: 'GET', callbackDefinition: async () => ({}), lambdaOptions: { vpc: 'main' } }],
        },
        messageHandlerDefinitions: [{ name: 'onEvent', topic: 'events', callback: async () => undefined, resources: {}, lambdaOptions: { vpc: 'main' } }],
        queueHandlerDefinitions: [{ name: 'onJob', queue: 'jobs', callback: async () => undefined, resources: {}, lambdaOptions: { vpc: 'edge' } }],
        scheduleDefinitions: [{ name: 'sweep', schedule: { every: { hours: 1 } }, callback: async () => undefined, resources: {}, lambdaOptions: { vpc: 'main' } }],
    } as unknown as Partial<LambadaRunArguments>

    beforeAll(() => stack('named', functions))

    test.each([
        { kind: 'an endpoint', name: 'getPet', vpc: main },
        { kind: 'a subscription', name: 'onEvent', vpc: main },
        { kind: 'a queue handler', name: 'onJob', vpc: edge },
        { kind: 'a schedule', name: 'sweep', vpc: main },
    ])('$kind, granted its network interfaces', async ({ name, vpc }) => {
        expect(functionOf('named', name).vpcConfig).toEqual(vpc)
        expect(policyOf('named', name)).toContain(networkInterfaces)
    })
})

describe("the defaults' vpc", () => {
    const definitions = (lambdaOptions?: LambdaOptions) => ({
        api: {
            lambdaDefaultOptions: { vpc: 'main' },
            endpointDefinitions: [{ name: 'getPet', path: '/pets', method: 'GET', callbackDefinition: async () => ({}), lambdaOptions }],
        },
    }) as unknown as Partial<LambadaRunArguments>

    test('reaches a function that sets none', async () => {
        await stack('defaulted', definitions())

        expect(functionOf('defaulted', 'getPet').vpcConfig).toEqual(main)
        expect(policyOf('defaulted', 'getPet')).toContain(networkInterfaces)
    })

    test('is left by a function setting vpc: false, without network interfaces', async () => {
        await stack('optedOut', definitions({ vpc: false }))

        expect(functionOf('optedOut', 'getPet').vpcConfig).toEqual({ subnetIds: [], securityGroupIds: [] })
        expect(policyOf('optedOut', 'getPet')).not.toContain(networkInterfaces)
    })

    test("gives way whole to a function's own vpcConfig", async () => {
        await stack('ownConfig', definitions({ vpcConfig: own }))

        expect(functionOf('ownConfig', 'getPet').vpcConfig).toEqual(own)
    })

    test('is refused by name, before anything is built, when vpcsRef does not declare it', () => {
        expect(() => run('proj', 'unknownDefault', {
            vpcsRef,
            api: { lambdaDefaultOptions: { vpc: 'mian' } },
        } as LambadaRunArguments)).toThrow(/\(stack default\)\s+vpc 'mian' — the stack has: main, edge/)
    })
})

describe('a function built past preflight', () => {
    test('is refused by a creator naming a vpc vpcsRef does not declare', () => {
        expect(() => run('proj', 'creator', {
            vpcsRef,
            bundles: () => bundle,
            scheduleDefinitions: [() => ({ name: 'sweep', schedule: { every: { hours: 1 } }, callback: bundle, resources: {}, lambdaOptions: { vpc: 'mian' } })],
        } as unknown as LambadaRunArguments)).toThrow("sweep: runs in vpc 'mian', which vpcsRef does not declare. The stack has: main, edge.")
    })
})
