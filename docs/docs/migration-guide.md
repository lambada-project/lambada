---
id: migration-guide
title: Migration guide
sidebar_label: Migration guide
slug: /migration
description: Move older stacks to declarative grants, named authorizers and current options, and from Attire to Lambada.
---

Older APIs keep working. Each section below shows what replaces one and what changes in a deployed stack when you switch.

## Grant lists to grant maps

Older declarations reach resources through a [creator](concepts#plain-declarations-and-creators) and a list of grants:

```ts
// Before
(context) => ({
    name: 'listTodos', path: '/todos', method: 'GET', callbackDefinition: listTodos,
    resources: [
        { table: context.databases?.todos, access: [LambdaResourceAccess.DynamoDbQuery] },
        { topic: context.messaging?.todoCreated, access: [LambdaResourceAccess.SNSPublish] },
    ],
})
```

```ts
// After
{
    name: 'listTodos', path: '/todos', method: 'GET', callbackDefinition: listTodos,
    resources: {
        table: { todos: ['dynamodb:Query'] },
        topic: { todoCreated: ['sns:Publish'] },
    },
}
```

What you gain:

- the names are checked before any function is built, with every mistake listed at once, instead of a deploy-time failure;
- actions are typed by service;
- the function sees only the [`environmentVariables`](permissions#environment-variables) it picks with `envVar`.

What to check: a function moving from a list to a map **stops receiving the whole `environmentVariables` pool**. List the variables it reads under `resources.envVar`, or move them to `globalEnvironmentVariables`.

A map grants the same IAM statements as the list it replaces. Keep the endpoint's `name`, or leave it out if it had none, so the function keeps its name and isn't replaced. Run `pulumi preview` and check that the only changes are to environment variables.

## `options` to `lambdaOptions`

An endpoint's `options` is now `lambdaOptions`, the name every other function kind uses. They deploy identically. Set one, not both.

## Authorizers

`auth.lambdaAuthorizers`, `auth.authorizerPools`, `auth.extraAuthorizers` and the per-endpoint `useCognitoAuthorizer`, `lambdaAuthorizer` and `enableAuth` are replaced by authorizers declared by name. See [Moving from the deprecated fields](authorizers#moving-from-the-deprecated-fields).

## Keys for tables

A table without an `encryptionKeyName` is encrypted with the key declared as `keys.dynamodb`, if there is one, and the deploy logs a warning. Set `encryptionKeyName: 'dynamodb'` on those tables to keep their encryption once the fallback is removed.

## Index keys move to `keySchemas` (1.31)
`@lambada/core` 1.31 hands every table index to the AWS provider with `keySchemas`, which replaces the deprecated `hashKey` and `rangeKey`. A table deployed with an earlier provider may record the index in its state with `hashKey` and `rangeKey` only. The provider then reads the index as a different one, and **deletes and recreates it**: queries on it fail until DynamoDB has backfilled it again.

Before a stack's first deploy with 1.31 or later, refresh it once **with the program**:

```bash
pulumi refresh --run-program --stack <stack>
pulumi stack export --stack <stack> | npx lambada-check-index-key-schemas
pulumi preview --diff --stack <stack>   # the tables show no change to globalSecondaryIndexes
```

Running the program loads the provider version the program depends on, and that provider records each index's `keySchemas` next to its `hashKey` and `rangeKey`. A plain `pulumi refresh` runs the provider version the state was written with, which may record nothing new. After the refresh:
- 1.31 deploys the indexes unchanged;
- a deploy with an earlier version, which states `hashKey` and `rangeKey`, also deploys them unchanged.

`lambada-check-index-key-schemas` reads the export and exits non-zero, naming each table and index, while any index still records `hashKey` without `keySchemas`. Run it in CI before `pulumi up` to catch a stack that missed the refresh.

A refresh also takes into the state any change made to the stack's resources outside Pulumi, as every refresh does. Read its summary.

**Check the preview before deploying.** A table index showing `- hashKey` or `- rangeKey` will be recreated. The exception is a deploy that also adds or removes indexes: its preview redraws the untouched indexes with the same lines.

## From Attire to Lambada (March 2021)

The breaking changes were kept to a minimum. Rename `@attire` to `@lambada`, then:

- **Core library is now `@lambada/core`.**
- **`EmbroideryContext` is renamed `LambadaResources`.** Replace one with the other. Types such as `EmbroideryCallback` and `EmbroideryRequest` keep their names.
- **Runtime helpers moved from `@attire/core/dist/lib/api/utils` to `@lambada/utils`.** Shipping them in the core library made Pulumi bundle it into every function. `@lambada/utils` is light, with no runtime dependencies besides the AWS SDK.
