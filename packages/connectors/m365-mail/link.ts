// The one place this connector reads a Graph `@odata.nextLink` or `@odata.deltaLink`: the executor's parser, which
// never reads the link's path and sends its query through requestFor.
export { callFromLink } from "../../executor/connector.ts";
