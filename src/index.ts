import { z } from "genkit";
import { GeminiAgentRunner } from "./gemini";
import { v4 as uuid } from "uuid";
import fs from "fs/promises";
import path from "path";
import { ai } from "./genkit";

export * from "./genkit";
export * from "./eval-actions";

const TercaTestSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  preamble: z.string().optional(),
  postamble: z.string().optional(),
  prompt: z.string(),
});

const RunAgentInputSchema = z.object({
  workspaceDir: z.string(),
  control: z.boolean().optional(),
  test: TercaTestSchema,
});

const RunAgentOutputSchema = z.object({
  workspaceDir: z.string(),
  success: z.boolean(),
});

export const dummyTest = ai.defineFlow(
  {
    name: "dummyTest",
  },
  async (input) => {
    return input;
  }
);

// const PREAMABLE = `\n=== Tips:
//   - Flows can be run as functions, eg: 'const result = await myFlow(...)'
//   - Don't use the genkit CLI commands ('genkit start/flow:run/...') to test your changes. Stick to the instructed command\n`;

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
  async (input, { sendChunk }) => {
    const invocationId = uuid().substring(0, 6);
    const agent = new GeminiAgentRunner();
    const test = input.test;
    const testId = `${invocationId}-${test.name}`;
    let success = false;

    await ai.run("setup-workspace", async (): Promise<void> => {
      await fs.cp(input.workspaceDir, path.resolve(testId), {
        recursive: true,
      });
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
      control: input.control ?? false,
      prompt: JSON.stringify(test.prompt + (test.postamble ?? POSTAMBLE)),
      sendChunk,
    };
    console.log(`-- Running agent: ${agent} ---\n`);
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
      console.log(e);
      success = false;
      fileContent = "FILE NOT FOUND";
    } finally {
      clearTimeout(timeout);
    }

    await ai.run("code-output", test.prompt, async (p): Promise<string> => {
      return fileContent;
    });

    console.log(`\n--- End of agent: ${agent} ---`);
    return {
      workspaceDir: testWorkspace,
      success,
      "genkit:ai:internal": {
        traceId: agentResponse?.traceId,
      },
    };
  }
);

export const runAgentControl = ai.defineFlow(
  {
    name: "runAgentControl",
    inputSchema: RunAgentInputSchema,
    outputSchema: RunAgentOutputSchema,
  },
  async (input, { sendChunk }) => {
    return await runAgent({ ...input, control: true }, { onChunk: sendChunk });
  }
);
