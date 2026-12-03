import { StreamableHTTPTransport } from "@hono/mcp";
import type { Context } from "hono";
import type { WorkerEnvironment } from "./http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { profile, ProfileSchema } from "../content/profile";
import { resume, ResumeSchema } from "../content/resume";
import { writing, WritingEntrySchema } from "../content/writing";
import {
  getProjectDetail, listProjectSummaries, ProjectDetailSchema,
  ProjectSummarySchema, ProjectSlugSchema, SearchQuerySchema,
} from "../content/projects";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
};
const projects = listProjectSummaries().map(summary => ({
  summary,
  text: [summary.name, summary.category, summary.summary, ...summary.tags,
    getProjectDetail(summary.slug)!.document].join(" ").toLowerCase(),
}));
const articles = writing.map(entry => ({
  entry,
  text: [entry.title, entry.description, entry.publication].join(" ").toLowerCase(),
}));

function matchTerms(text: string, terms: string[]): string[] {
  return terms.filter(term => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}`).test(text);
  });
}

function asJson(value: Record<string, unknown>) {
  return {
    structuredContent: value,
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

const jsonSchemaValidator = new AjvJsonSchemaValidator();
const projectListSchema = z.object({ projects: z.array(ProjectSummarySchema) });
const writingListSchema = z.object({ writing: z.array(WritingEntrySchema) });
const projectInputSchema = z.object({ slug: ProjectSlugSchema.describe("Slug from list_projects, e.g. shoutout") }).strict();
const searchInputSchema = z.object({ query: SearchQuerySchema.describe("2–200 characters, e.g. local AI dictation") }).strict();
const searchOutputSchema = z.object({
  query: z.string(),
  results: z.array(ProjectSummarySchema.extend({ matchedTerms: z.array(z.string()) })).max(5),
  writingResults: z.array(WritingEntrySchema.extend({ matchedTerms: z.array(z.string()) })).max(5),
});

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "ezra-apple", version: "2.0.0" }, {
    jsonSchemaValidator,
    instructions: "Explore Ezra Apple's curated public work. list_projects returns a compact catalog; get_project returns one complete Markdown document including background, engineering choices, implementation, and evidence. No depth selection or follow-up section calls are needed. list_writing returns published article metadata and original URLs, not full article text. search_work is keyword search across project documents and writing metadata, not semantic search. Its results field contains projects and writingResults contains articles. get_resume returns structured experience, education, projects, skills, and a PDF link. Cite the public evidence links in each document; this content is authored, not independently verified.",
  });

  server.registerTool("get_profile", {
    title: "Get profile", annotations: READ_ONLY_ANNOTATIONS,
    description: "Ezra Apple's public identity, links, and published writing, identical to GET /api/profile data.",
    outputSchema: ProfileSchema,
  }, () => asJson(profile));

  server.registerTool("list_projects", {
    title: "List projects", annotations: READ_ONLY_ANNOTATIONS,
    description: "Compact authored project catalog. Use a slug with get_project to read its entire document in one call.",
    outputSchema: projectListSchema,
  }, () => asJson({ projects: listProjectSummaries() }));

  server.registerTool("list_writing", {
    title: "List writing", annotations: READ_ONLY_ANNOTATIONS,
    description: "Published articles with titles, descriptions, publications, and original URLs. Identical to GET /api/writing data. Follow each URL to read the full article.",
    outputSchema: writingListSchema,
  }, () => asJson({ writing }));

  server.registerTool("get_project", {
    title: "Read project document", annotations: READ_ONLY_ANNOTATIONS,
    description: "One complete project document with a concise overview, implementation details, and public source links. Identical to GET /api/projects/:slug data. No depth parameter is needed.",
    inputSchema: projectInputSchema,
    outputSchema: ProjectDetailSchema,
  }, ({ slug }) => {
    const project = getProjectDetail(slug);
    if (!project) return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify({ error: `Unknown project: ${slug}`, knownSlugs: listProjectSummaries().map(p => p.slug) }) }],
    };
    return asJson(project);
  });

  server.registerTool("search_work", {
    title: "Search work", annotations: READ_ONLY_ANNOTATIONS,
    description: "Keyword search across project documents and writing metadata. Returns up to five projects in results and five articles in writingResults, with matched terms. Use get_project for project documents or follow an article's href for its full text.",
    inputSchema: searchInputSchema,
    outputSchema: searchOutputSchema,
  }, ({ query }) => {
    const terms = [...new Set(query.toLowerCase().split(/\s+/))];
    const results = projects.map(({ summary, text }) => {
      const matchedTerms = matchTerms(text, terms);
      return { ...summary, matchedTerms };
    }).filter(p => p.matchedTerms.length > 0)
      .sort((a, b) => b.matchedTerms.length - a.matchedTerms.length).slice(0, 5);
    const writingResults = articles.map(({ entry, text }) => ({ ...entry, matchedTerms: matchTerms(text, terms) }))
      .filter(entry => entry.matchedTerms.length > 0)
      .sort((a, b) => b.matchedTerms.length - a.matchedTerms.length).slice(0, 5);
    return asJson({ query, results, writingResults });
  });

  server.registerTool("get_resume", {
    title: "Get résumé", annotations: READ_ONLY_ANNOTATIONS,
    description: "Structured public résumé with experience, education, projects, skills, and PDF metadata. Identical to GET /api/resume data.",
    outputSchema: ResumeSchema,
  }, () => asJson(resume));
  return server;
}

export async function handleMcpRequest(context: Context<WorkerEnvironment>, message: unknown) {
  const server = createMcpServer();
  const transport = new StreamableHTTPTransport({ enableJsonResponse: true });
  try {
    await server.connect(transport);
    return (await transport.handleRequest(context, message)) ?? new Response(null, { status: 202 });
  } finally {
    await server.close();
  }
}
