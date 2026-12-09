import { defineApp } from "convex/server";
import objects from "../../src/component/convex.config.js";

const app = defineApp();
app.use(objects);

export default app;
