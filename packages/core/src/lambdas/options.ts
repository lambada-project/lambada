import type { Input } from '@pulumi/pulumi'
import type { FunctionVpcConfig, LambdaOptions } from '.'
import type { LambadaResources } from '../context'
import type { MissingResource } from '../resources/diagnostics'

/** The VPCs a function may run in by name, as `lambdaOptions.vpc` selects them. */
export type LambadaVpcsRef = Record<string, Input<FunctionVpcConfig>>

/** Each option the function sets, and the stack's where it sets none; the VPC whole, as `layerOptions` takes it. */
export function mergeOptions(lambdaOptions: LambdaOptions | undefined, globalOptions: LambdaOptions | undefined): LambdaOptions {
    return layerOptions(lambdaOptions, globalOptions)
}

/** Each option the function sets, and the stack's where it sets none, key by key. */
const mergeKeys = (lambdaOptions: LambdaOptions | undefined, globalOptions: LambdaOptions | undefined): LambdaOptions => {
    const keys = new Set([...Object.keys(globalOptions ?? {}), ...Object.keys(lambdaOptions ?? {})]) as Set<keyof LambdaOptions>
    return Object.fromEntries([...keys].map(key => [key, lambdaOptions?.[key] ?? globalOptions?.[key]]))
}

/** The VPC `vpcs` declares under this name, never one an object inherits, such as `constructor`. */
const vpcNamed = (vpcs: LambadaVpcsRef | undefined, name: string): Input<FunctionVpcConfig> | undefined =>
    vpcs !== undefined && Object.prototype.hasOwnProperty.call(vpcs, name) ? vpcs[name] : undefined

const isOptions = (options: unknown): options is { vpc?: unknown, vpcConfig?: unknown } =>
    typeof options === 'object' && options !== null

/** `vpc` and `vpcConfig` are one setting, the VPC the function runs in; a set of options says it once. */
export const vpcProblems = (name: string, options: unknown): string[] =>
    isOptions(options) && options.vpc !== undefined && options.vpcConfig !== undefined
        ? [`${name}: sets both vpc and vpcConfig in its lambda options, which are one setting. Keep one.`]
        : []

/** Whether these options decide the VPC, including deciding there is none. */
const decidesVpc = (options: LambdaOptions | undefined): options is LambdaOptions =>
    options?.vpc !== undefined || options?.vpcConfig !== undefined

/**
 * Merges each option key by key, most specific first, except the VPC: it is taken whole
 * from the first options that set `vpc` or `vpcConfig`, so a function naming a VPC is not handed
 * the subnets of a default it overrides, and `vpc: false` leaves it out of one.
 */
export const layerOptions = (...layers: (LambdaOptions | undefined)[]): LambdaOptions => {
    const { vpc: _vpc, vpcConfig: _vpcConfig, ...merged } = layers.reduceRight<LambdaOptions>((defaults, layer) => mergeKeys(layer, defaults), {})
    const deciding = layers.find(decidesVpc)

    return {
        ...merged,
        ...(deciding?.vpc !== undefined && { vpc: deciding.vpc }),
        ...(deciding?.vpcConfig !== undefined && { vpcConfig: deciding.vpcConfig }),
    }
}

/** What `run()`'s defaults are called in a message, which has no function to name. */
export const STACK_DEFAULT = '(stack default)'

/**
 * The options a function is built with: its own over the stack's `api.lambdaDefaultOptions`, with a
 * VPC selected by name turned into the `vpcConfig` the stack's `vpcsRef` holds for it. `createLambda`
 * never sees `vpc`, so it grants network interfaces exactly when there is a `vpcConfig`.
 *
 * `own` is most specific first. `preflight` reports the same problems for a declaration; a creator's
 * function is built past it, so they are refused here too.
 */
export const resolveLambdaOptions = (
    context: Pick<LambadaResources, 'api' | 'vpcs'>,
    functionName: string,
    ...own: (LambdaOptions | undefined)[]
): LambdaOptions => {
    const problems = [
        ...own.flatMap(options => vpcProblems(functionName, options)),
        ...vpcProblems(STACK_DEFAULT, context.api?.lambdaOptions),
    ]
    if (problems.length > 0) throw new Error(problems.join('\n'))

    const { vpc, ...options } = layerOptions(...own, context.api?.lambdaOptions)
    if (vpc === undefined || vpc === false) return options

    const vpcConfig = vpcNamed(context.vpcs, vpc)
    if (vpcConfig === undefined) {
        const available = Object.keys(context.vpcs ?? {})
        throw new Error(
            `${functionName}: runs in vpc '${vpc}', which vpcsRef does not declare. ` +
            `The stack has: ${available.length ? available.join(', ') : 'none'}.`
        )
    }

    return { ...options, vpcConfig }
}

/** The VPC these options name, if `vpcsRef` does not declare it. */
export const missingVpc = (
    context: Pick<LambadaResources, 'vpcs'>,
    functionName: string,
    options: unknown
): MissingResource[] => {
    const name = isOptions(options) ? options.vpc : undefined
    if (typeof name !== 'string' || vpcNamed(context.vpcs, name) !== undefined) return []

    return [{ functionName, kind: 'vpc', name, available: Object.keys(context.vpcs ?? {}) }]
}
