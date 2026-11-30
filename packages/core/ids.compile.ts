import type { BusinessId, TaskId } from "./ids.ts";

declare const business: BusinessId;
declare const task: TaskId;
declare function takesTask(id: TaskId): void;
declare function takesBusiness(id: BusinessId): void;

takesTask(task);
takesBusiness(business);
// @ts-expect-error
takesTask(business);
// @ts-expect-error
takesBusiness(task);
// @ts-expect-error
takesTask("task_01ARYZ6S41TSV4RRFFQ69G5FAV");
