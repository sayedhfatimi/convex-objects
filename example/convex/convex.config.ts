import { defineApp } from "convex/server";
import objects from "../../src/component/convex.config.js";

const app = defineApp();
app.use(objects);
// The docs' samples (`readmeExamples.ts`) and each guide (`guides/*.ts`)
// declare their own stores, so each has its own mount: one `Objects`
// instance per component instance.
app.use(objects, { name: "docs" });
app.use(objects, { name: "profilePictures" });
app.use(objects, { name: "videoUploads" });
app.use(objects, { name: "workerOutputs" });
// The self-hosted runtime probes' own stores (`backendProbes.ts`).
app.use(objects, { name: "backendProbes" });

export default app;
