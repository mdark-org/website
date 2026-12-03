import { drizzle } from "drizzle-orm/d1";
import { defineRelationsPart } from "drizzle-orm/relations";
import * as content from "./content";
import * as sync from "./sync";

export * from "./content";
export * from "./sync";

export const schema = { ...sync, ...content };

export const relationPart = defineRelationsPart(schema, (r) => ({
  sourceHeads: {
    syncRun: r.one.syncRun({
      from: r.sourceHeads.syncRunId,
      to: r.syncRun.id,
      optional: false,
    }),
  },
  syncRun: {
    sourceHead: r.one.sourceHeads({
      from: r.syncRun.id,
      to: r.sourceHeads.syncRunId,
    }),
    runDatasources: r.many.runDatasource({
      from: r.syncRun.id,
      to: r.runDatasource.syncRunId,
    }),
  },
  runDatasource: {
    syncRun: r.one.syncRun({
      from: r.runDatasource.syncRunId,
      to: r.syncRun.id,
      optional: false,
    }),
    datasource: r.one.datasource({
      from: r.runDatasource.datasourceId,
      to: r.datasource.id,
      optional: false,
    }),
  },
  datasource: {
    runDatasources: r.many.runDatasource({
      from: r.datasource.id,
      to: r.runDatasource.datasourceId,
    }),
    pageRefs: r.many.pageRef({
      from: r.datasource.id,
      to: r.pageRef.datasourceId,
    }),
  },
  pageRef: {
    datasource: r.one.datasource({
      from: r.pageRef.datasourceId,
      to: r.datasource.id,
      optional: false,
    }),
    revision: r.one.pageRevision({
      from: r.pageRef.revisionId,
      to: r.pageRevision.revisionId,
      optional: false,
    }),
  },
  pageRevision: {
    content: r.one.pageContent({
      from: r.pageRevision.contentHash,
      to: r.pageContent.hash,
      optional: false,
    }),
    pageRefs: r.many.pageRef({
      from: r.pageRevision.revisionId,
      to: r.pageRef.revisionId,
    }),
    sections: r.many.pageSection({
      from: r.pageRevision.revisionId,
      to: r.pageSection.revisionId,
    }),
  },
  pageSection: {
    revision: r.one.pageRevision({
      from: r.pageSection.revisionId,
      to: r.pageRevision.revisionId,
      optional: false,
    }),
  },
  pageContent: {
    revisions: r.many.pageRevision({
      from: r.pageContent.hash,
      to: r.pageRevision.contentHash,
    }),
  },
}));

export const relations = { ...relationPart };
export type DB = ReturnType<typeof drizzle<typeof relations>>;
export type D1DB = DB;
