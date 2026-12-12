# Mounting

How the component is mounted in your Convex app, and the type that describes its API.

## `convex.config`

```ts
import workpool from "@convex-dev/workpool/convex.config";
import { defineComponent } from "convex/server";

const component = defineComponent("objects");
component.use(workpool, { name: "verify" });
component.use(workpool, { name: "transfer" });
component.use(workpool, { name: "callbacks" });
component.use(workpool, { name: "cleanup" });

export default component;
```

The component definition, the default export of `@sayedhfatimi/convex-objects/convex.config` (also importable as `@sayedhfatimi/convex-objects/convex.config.js`). Mount it in your app's `convex/convex.config.ts` with `app.use(objects)` or `app.use(objects, { name })`, where `objects` is the imported default export and `app` comes from `defineApp()`.

**Parameters:** the second argument of `app.use`.

- `name` (`string`), optional. The name the component is mounted under. It decides the key under `components` in your generated `api` file: `components.<name>`. Without it the component keeps the name it is defined with, `"objects"`, so it is `components.objects`.

**Behaviour:**

- The name you choose is the one place to keep consistent. `components.<name>` is the `component` you pass to `new Objects`, and `<name>` is the `name` you pass to [`register`](testing.md#register) in tests.
- The component installs four Workpools of its own, named `verify`, `transfer`, `callbacks` and `cleanup`, using `@convex-dev/workpool`. `verify` carries upload verification, content-type changes, and the provider deletes your app asks for: [`delete`](register.md#delete) and [`deleteMany`](register.md#deletemany), and expiry; `transfer` carries copy, move, adoption and prefix-delete jobs; `callbacks` carries the calls to your `onUploaded` and `onDeleted` hooks; `cleanup` (at most four at a time) carries every cleanup that runs in the background, so none holds up verification: a prefix delete's one-by-one provider deletes, a move's delete of its source bytes, a replaced object's previous version, bytes a late upload link wrote after a delete or a failure, a failed upload's cleanup, and the hourly retry of any delete that ran out of retries. One exception: a prefix delete's object that waited for a content type change is deleted on `verify` when the change's completion queues its delete. They are part of the component: you do not mount them in your app.
- To keep two separate sets of stores, mount the component twice under two names and construct one `Objects` for each mount.
- In tests, `register` registers the same four Workpools.

**See also:** [`Objects`](objects-client.md#objects), [`ComponentApi`](#componentapi), [Get started](../get-started/README.md#install), which shows the mount.

## `ComponentApi`

The type of the mounted component's API, imported as `import type { ComponentApi } from "@sayedhfatimi/convex-objects/_generated/component.js"`. It is the type of the first argument of `new Objects`. `components.<name>` from your generated `api` file has this shape.

- `ComponentApi` takes an optional type parameter `Name extends string | undefined`, defaulting to `string | undefined`. Plain `ComponentApi` is what `Objects` expects.
- The component's functions are internal and can change in any release: call them through the `Objects` class, not through `components.<name>` directly.

**See also:** [`Objects`](objects-client.md#objects), [`component`](objects-client.md#component).
