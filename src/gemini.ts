import { spawn } from "child_process";
import fs from "fs/promises";
import { Genkit, StreamingCallback } from "genkit";
import path from "path";
import { parseTelemetryLog } from "./utils";

export interface AgentRunnerOptions {
  ai: Genkit;
  workspaceDir: string;
  prompt: string;
  signal?: AbortSignal;
  sendChunk?: StreamingCallback<string>;
  traceId: string;
  spanId: string;
}

export interface AgentRunnerResponse {
  done?: boolean;
  exitCode?: number;
  output?: string;
  /** usage information about the run, only provided on last chunk */
  stats?: any;
  traceId?: string;
}

async function prepareForGemini(
  geminiDir: string,
  artifactsDir: string,
  otlpEndpoint: string
) {
  await fs.mkdir(geminiDir, { recursive: true });
  await fs.mkdir(artifactsDir, { recursive: true });
  const settingsFile = path.join(geminiDir, "settings.json");

  let settings: any = {};
  try {
    settings = JSON.parse(await fs.readFile(settingsFile, "utf-8"));
  } catch (e: any) {
    if (e.code !== "ENOENT") {
      throw e;
    }
  }

  settings.telemetry = {
    enabled: true,
    target: "local",
    otlpEndpoint,
    otlpProtocol: "http",
  };
  await fs.writeFile(settingsFile, JSON.stringify(settings, null, 2));
}

async function runGemini(
  options: AgentRunnerOptions,
  args: string[],
  onChunk: (chunk: Buffer) => void
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = spawn("gemini", args, {
    cwd: options.workspaceDir,
    env: {
      ...process.env,
      GEMINI_DEV_TRACING: "true",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  console.log("gemini", args, {
    cwd: options.workspaceDir,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk);
    console.log("chunk out");
    console.log(chunk.toString("utf-8"));
    onChunk(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk);
    console.log("chunk err");
    console.log(chunk.toString("utf-8"));
    onChunk(chunk);
  });

  let exitCode: number;
  try {
    exitCode = await new Promise<number>((resolve, reject) => {
      const onAbort = () => {
        child.kill();
        reject(new Error("Aborted"));
      };
      options.signal?.addEventListener("abort", onAbort);

      child.on("close", (code) => {
        options.signal?.removeEventListener("abort", onAbort);
        resolve(code ?? -1);
      });

      child.on("error", (err) => {
        options.signal?.removeEventListener("abort", onAbort);
        reject(err);
      });
    });
  } catch (err: any) {
    if (err.message === "Aborted") {
      exitCode = -1;
    } else {
      throw err;
    }
  }

  const stdout = Buffer.concat(stdoutChunks as readonly Uint8Array[]).toString(
    "utf-8"
  );
  const stderr = Buffer.concat(stderrChunks as readonly Uint8Array[]).toString(
    "utf-8"
  );

  return { stdout, stderr, exitCode };
}

async function processGeminiOutput(
  stdout: string,
  exitCode: number,
  artifactsDir: string,
  startTime: number
): Promise<{ output: string; stats: any }> {
  if (!stdout) {
    return { output: "EMPTY", stats: undefined };
  }

  const outputFile = path.join(artifactsDir, "gemini-output.json");
  await fs.writeFile(outputFile, stdout);

  let json: any;
  try {
    json = JSON.parse(stdout);
  } catch (e: any) {
    if (exitCode !== 0) {
      const match = stdout.match(/{[\s\S]*}/);
      if (match) {
        try {
          json = JSON.parse(match[0]);
        } catch (e2) {
          // ignore
        }
      }
    }
    if (!json) {
      return {
        output: `\nError parsing JSON output: ${e.message}\n`,
        stats: undefined,
      };
    }
  }

  if (json.response) {
    return { output: json.response, stats: undefined };
  }

  let stats: any;
  if (json.stats && json.stats.models) {
    let totalRequests = 0;
    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalOutputTokens = 0;

    for (const modelName in json.stats.models) {
      const modelMetrics = json.stats.models[modelName];
      if (modelMetrics.api) {
        totalRequests += modelMetrics.api.totalRequests || 0;
      }
      if (modelMetrics.tokens) {
        totalInputTokens += modelMetrics.tokens.prompt || 0;
        totalCachedInputTokens += modelMetrics.tokens.cached || 0;
        totalOutputTokens += modelMetrics.tokens.candidates || 0;
      }
    }

    stats = {
      requests: totalRequests,
      inputTokens: totalInputTokens,
      cachedInputTokens: totalCachedInputTokens,
      outputTokens: totalOutputTokens,
      durationSeconds: (Date.now() - startTime) / 1000,
    };
  }

  if (json.error) {
    return { output: `\nError: ${json.error.message}\n`, stats };
  }

  return { output: "EMPTY", stats };
}

export class GeminiAgentRunner {
  stream(sendChunk: StreamingCallback<string>, chunk: Buffer) {
    const bufString = chunk.toString("utf-8");
    if (!bufString.startsWith("[DEBUG]")) {
      sendChunk(bufString);
    }
  }

  async run(options: AgentRunnerOptions): Promise<AgentRunnerResponse> {
    const startTime = Date.now();
    const geminiDir = path.join(options.workspaceDir, ".gemini");
    const artifactsDir = path.join(options.workspaceDir, `artifacts`);
    const args = [
      "-p",
      options.prompt,
      "-d",
      "--yolo",
      "--output-format",
      "json",
    ];
    const logger = process.stderr;
    const ai = options.ai;
    let stats: any = undefined;

    const agentOut = await ai.run(
      "run-agent",
      args,
      async (args: string[]): Promise<AgentRunnerResponse> => {
        try {
          const telemetryApiUrl = process.env["GENKIT_TELEMETRY_SERVER"]!;
          const otlpEndpoint = `${telemetryApiUrl}/api/otlp/${options.traceId}/${options.spanId}`;
          console.log(`OTLP: ${otlpEndpoint}`);

          await prepareForGemini(geminiDir, artifactsDir, otlpEndpoint);

          const { stdout, exitCode } = await runGemini(
            options,
            args,
            (chunk) => {
              if (options.sendChunk) {
                this.stream(options.sendChunk, chunk);
              }
            }
          );

          const result = await processGeminiOutput(
            stdout,
            exitCode,
            artifactsDir,
            startTime
          );
          stats = result.stats;

          if (exitCode !== 0 && !stats) {
            const telemetryFile = path.join(artifactsDir, "telemetry.log");
            stats = await parseTelemetryLog(telemetryFile, (msg) =>
              logger.write(msg)
            );
          }

          // Return output to track in custom span
          return { done: true, output: result.output, stats };
        } finally {
          // Optionally clean up the workspace.
          // await fs.rm(geminiDir, { recursive: true, force: true });
        }
      }
    );
    return agentOut;
  }
}
