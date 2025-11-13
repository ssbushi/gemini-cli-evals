import { z } from "genkit";
import { GeminiAgentRunner } from "./gemini";
import { v4 as uuid } from "uuid";
import fs from "fs/promises";
import path from "path";
import { ai } from "./genkit";

export * from "./genkit";
export * from "./eval-actions";

const TestSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  preamble: z.string().optional(),
  postamble: z.string().optional(),
  prompt: z.string(),
});

const RunAgentInputSchema = z.object({
  workspaceDir: z.string(),
  control: z.boolean().optional(),
  test: TestSchema,
});

const RunAgentOutputSchema = z.object({
  workspaceDir: z.string(),
  success: z.boolean(),
});

const POSTAMBLE = `\n=== Additional Instructions
  - check for typescript errors using \`npx tsc --noEmit\`
  - abort if you can't fix an issue after three attempts
  - do not try to directly run generated scripts to test behavior`;

export const runAgent = ai.defineFlow(
  {
    name: "runAgent",
    inputSchema: RunAgentInputSchema,
    outputSchema: RunAgentOutputSchema,
  },
  async (input, { sendChunk, trace }) => {
    const invocationId = uuid().substring(0, 6);
    const agent = new GeminiAgentRunner();
    const test = input.test;
    const testId = `${invocationId}-${test.name}`;
    let success = false;

    await fs.cp(input.workspaceDir, path.resolve(testId), {
      recursive: true,
    });
    const testWorkspace = testId;

    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, 180 * 1000);

    const runnerOpts = {
      ai,
      workspaceDir: testWorkspace,
      signal: controller.signal,
      prompt: JSON.stringify(test.prompt + (test.postamble ?? POSTAMBLE)),
      sendChunk,
      spanId: trace.spanId,
      traceId: trace.traceId,
    };
    console.log(`--- Running agent ---`);
    let fileContent;
    let agentResponse;
    try {
      agentResponse = await agent.run(runnerOpts);
      fileContent = await fs.readFile(
        path.resolve(testWorkspace, "src", "index.ts"),
        "utf-8"
      );
      success = true;
    } catch (e) {
      success = false;
      fileContent = "FILE NOT FOUND";
    } finally {
      clearTimeout(timeout);
    }

    await ai.run("index-content", test.prompt, async (_): Promise<string> => {
      return fileContent;
    });

    console.log(`\n--- End of agent ---`);
    return {
      workspaceDir: testWorkspace,
      success,
    };
  }
);

/** Dummy wrapper to mark these as "control" */
export const runAgentControl = ai.defineFlow(
  {
    name: "runAgentControl",
    inputSchema: RunAgentInputSchema,
    outputSchema: RunAgentOutputSchema,
  },
  async (input, { sendChunk }) => {
    return await runAgent({ ...input }, { onChunk: sendChunk });
  }
);
