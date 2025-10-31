import { spawn } from "child_process";
import fs from "fs/promises";
import { StreamingCallback, Genkit } from "genkit";
import path from "path";
import { createInterface } from "node:readline";

export interface AgentRunnerOptions {
  ai: Genkit;
  workspaceDir: string;
  prompt: string;
  signal?: AbortSignal;
  control?: boolean;
  sendChunk?: StreamingCallback<string>;
  rulesFile?: string;
}

export interface AgentRunnerProgress {
  done?: boolean;
  exitCode?: number;
  output?: string;
  /** usage information about the run, only provided on last chunk */
  stats?: any;
}

export interface AgentRunnerResponse {
  done?: boolean;
  exitCode?: number;
  output?: string;
  /** usage information about the run, only provided on last chunk */
  stats?: any;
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
    const settingsFile = path.join(geminiDir, "settings.json");
    const args = [
      "-p",
      options.prompt,
      // "-m",
      // "gemini-2.5-flash",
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
      async (args: string[]): Promise<string> => {
        try {
          await fs.mkdir(geminiDir, { recursive: true });
          await fs.mkdir(artifactsDir, { recursive: true });

          let settings: any = {};
          try {
            settings = JSON.parse(await fs.readFile(settingsFile, "utf-8"));
          } catch (e: any) {
            if (e.code !== "ENOENT") {
              throw e;
            }
          }

          if (options.rulesFile) {
            const rulesBasename = path.basename(options.rulesFile);
            const rulesDest = path.join(options.workspaceDir, rulesBasename);
            await fs.copyFile(options.rulesFile, rulesDest);

            settings.context ??= {};
            if (!settings.context.fileName) {
              settings.context.fileName = rulesBasename;
            } else {
              const filenames = Array.isArray(settings.context.fileName)
                ? settings.context.fileName
                : [settings.context.fileName];
              if (!filenames.includes(rulesBasename)) {
                filenames.push(rulesBasename);
              }
              settings.context.fileName = filenames;
            }
          }

          let otlpEndpoint: string | undefined;
          const genkitProcess = spawn(
            "npx",
            ["-y", "genkit-cli", "start", "--non-interactive"],
            {
              cwd: options.workspaceDir,
              stdio: ["ignore", "pipe", "pipe"],
              env: {
                ...process.env,
                GENKIT_TELEMETRY_SERVER: "",
                // Force unbuffered output
                NODE_NO_READLINE: "1",
                PYTHONUNBUFFERED: "1",
              },
            }
          );

          // Create a promise that resolves when we find the URL or times out
          const findTelemetryUrl = new Promise<string | undefined>((resolve) => {
            const timeout = setTimeout(() => {
              console.log("⏱️ Timeout waiting for Genkit telemetry URL");
              resolve(undefined);
            }, 30000); // Increased timeout to 30 seconds

            // Process stdout data directly without readline for better reliability
            let buffer = "";
            
            genkitProcess.stdout.on("data", (chunk) => {
              const data = chunk.toString();
              buffer += data;
              console.log(`[Genkit] ${data}`);
              
              // Check for the telemetry URL in the accumulated buffer
              const lines = buffer.split(/\r?\n/);
              for (const line of lines) {
                const match = line.match(
                  /Telemetry API running on (http:\/\/[^\s]+)/
                );
                
                if (match) {
                  const telemetryApiUrl = match[1];
                  otlpEndpoint = `${telemetryApiUrl}/api/otlp`;
                  console.log(`✅ Genkit telemetry running on: ${otlpEndpoint}`);
                  clearTimeout(timeout);
                  resolve(otlpEndpoint);
                  return;
                }
              }
              
              // Keep only the last incomplete line in the buffer
              buffer = lines[lines.length - 1];
            });

            // Also check stderr in case the output goes there
            genkitProcess.stderr.on("data", (data) => {
              const str = data.toString();
              console.error(`[Genkit Error/Info] ${str}`);
              
              // Sometimes tools output to stderr
              const match = str.match(
                /Telemetry API running on (http:\/\/[^\s]+)/
              );
              
              if (match) {
                const telemetryApiUrl = match[1];
                otlpEndpoint = `${telemetryApiUrl}/api/otlp`;
                console.log(`✅ Genkit telemetry running on: ${otlpEndpoint} (from stderr)`);
                clearTimeout(timeout);
                resolve(otlpEndpoint);
              }
            });

            genkitProcess.on("close", (code) => {
              console.log(`Genkit process exited with code ${code}`);
              clearTimeout(timeout);
              resolve(undefined);
            });

            genkitProcess.on("error", (err) => {
              console.error("Failed to start Genkit process:", err);
              clearTimeout(timeout);
              resolve(undefined);
            });
          });

          otlpEndpoint = await findTelemetryUrl;

          if (!otlpEndpoint) {
            console.log("---------- exiting: Could not find Genkit telemetry URL");
            // Kill the genkit process if it's still running
            genkitProcess.kill();
            process.exit(1);
          }

          settings.telemetry = {
            enabled: true,
            target: "local",
            otlpEndpoint,
            otlpProtocol: "http",
          };

          if (Object.keys(settings).length > 0) {
            await fs.writeFile(settingsFile, JSON.stringify(settings, null, 2));
          }

          if (options.control === true) {
            const control = spawn(
              "gemini",
              ["extensions", "disable", "genkit", "--scope=workspace"],
              {
                cwd: options.workspaceDir,
                stdio: ["pipe", "pipe", "pipe"],
              }
            );
            let stdout = "";
            let stderr = "";
            control.stdout?.on("data", (data) => {
              stdout += data.toString();
              console.log("GEMINI out --- ", data.toString());
            });
            control.stderr?.on("data", (data) => {
              stderr += data.toString();
              console.log("GEMINI err --- ", data.toString());
            });

            const exitCode = await new Promise<number>((resolve) => {
              control.on("close", resolve);
            });
            console.log("Control exit code: ", exitCode);
            if (exitCode !== 0) {
              throw new Error("Error enforcing control");
            }
          }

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
            console.log(chunk.toString("utf-8"));
            if (options.sendChunk) {
              this.stream(options.sendChunk, chunk);
            }
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderrChunks.push(chunk);
            console.log(chunk.toString("utf-8"));
            if (options.sendChunk) {
              this.stream(options.sendChunk, chunk);
            }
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

          const stdout = Buffer.concat(
            stdoutChunks as readonly Uint8Array[]
          ).toString("utf-8");

          if (stdout) {
            const outputFile = path.join(artifactsDir, "gemini-output.json");
            await fs.writeFile(outputFile, stdout);
            let json;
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
                return stdout
                  ? stdout
                  : `\nError parsing JSON output: ${e.message}\n`;
              }
            }

            if (json) {
              if (json.response) {
                return json.response;
              }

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
                return `\nError: ${json.error.message}\n`;
              }
            }
          }

          if (exitCode !== 0 && !stats) {
            const telemetryFile = path.join(artifactsDir, "telemetry.log");
            stats = await parseTelemetryLog(telemetryFile, (msg) =>
              logger.write(msg)
            );
          }

          return "EMPTY";
        } finally {
          // await fs.rm(geminiDir, { recursive: true, force: true });
        }
      }
    );
    return { done: true, output: agentOut, stats };
  }
}

async function parseTelemetryLog(
  logPath: string,
  debug: (message: string) => void
): Promise<any> {
  let content: string;
  try {
    content = await fs.readFile(logPath, "utf-8");
  } catch (e: any) {
    if (e.code === "ENOENT") {
      return undefined;
    }
    throw e;
  }

  const stats: any = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    durationSeconds: 0,
  };

  const lines = content.split("\n");
  let firstHrTime: [number, number] | undefined;
  let lastHrTime: [number, number] | undefined;
  let inObject = false;
  let currentObjectLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("{")) {
      inObject = true;
      currentObjectLines = [line];
    } else if (inObject) {
      currentObjectLines.push(line);
    }

    if (line.startsWith("}") && inObject) {
      inObject = false;
      try {
        const obj = JSON.parse(currentObjectLines.join("\n"));
        currentObjectLines = [];

        if (obj.hrTime) {
          if (!firstHrTime) {
            firstHrTime = obj.hrTime;
          }
          lastHrTime = obj.hrTime;
        }

        if (obj.attributes?.["event.name"] === "gemini_cli.api_response") {
          stats.requests++;
        }

        if (obj.attributes) {
          for (const key in obj.attributes) {
            if (key.endsWith("_token_count")) {
              const val = obj.attributes[key];
              if (typeof val === "number") {
                if (key === "input_token_count") {
                  stats.inputTokens += val;
                } else if (key === "output_token_count") {
                  stats.outputTokens += val;
                } else if (key === "cached_content_token_count") {
                  stats.cachedInputTokens += val;
                }
              }
            }
          }
        }
      } catch (e: any) {
        debug(`Error parsing telemetry object: ${e.message}\n`);
      }
    }
  }

  if (firstHrTime && lastHrTime) {
    const start = firstHrTime[0] + firstHrTime[1] / 1e9;
    const end = lastHrTime[0] + lastHrTime[1] / 1e9;
    stats.durationSeconds = end - start;
  }

  if (
    stats.requests > 0 ||
    stats.inputTokens > 0 ||
    stats.outputTokens > 0 ||
    stats.cachedInputTokens > 0
  ) {
    return stats;
  }

  return undefined;
}
