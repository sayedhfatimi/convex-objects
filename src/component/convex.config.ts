import workpool from "@convex-dev/workpool/convex.config";
import { defineComponent } from "convex/server";

const component = defineComponent("objects");
component.use(workpool, { name: "verify" });
component.use(workpool, { name: "transfer" });
component.use(workpool, { name: "callbacks" });
component.use(workpool, { name: "cleanup" });

export default component;
