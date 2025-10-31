import { ai } from "./genkit";
import { BaseEvalDataPoint, EvalResponse } from "genkit/evaluator";
import { spawn } from "child_process";

export const compilesEval = ai.defineEvaluator(
  {
    name: `clix/compiles`,
    displayName: "Compiles success",
    definition: "Checks if a TS app compiles",
    isBilled: false,
  },
  async (datapoint: BaseEvalDataPoint) => {
    const workspaceDir = (datapoint.output as any)?.workspaceDir;
    const { score, message } = await commandSuccess({
      workspaceDir,
      payload: "npx tsc --noEmit",
    });

    return {
      testCaseId: datapoint.testCaseId,
      evaluation: {
        score,
        details: {
          reasoning: message,
        },
      },
    };
  }
);

export const commandSuccessEval = ai.defineEvaluator(
  {
    name: `clix/commandSuccess`,
    displayName: "Command success",
    definition: "Checks if a command succeeds",
    isBilled: false,
  },
  async (datapoint: BaseEvalDataPoint) => {
    const payload = (datapoint.reference as any)?.payload ?? "npx tsc --noEmit";
    const workspaceDir = (datapoint.output as any)?.workspaceDir;
    const payloads = Array.isArray(payload) ? payload : [payload];
    const scores: number[] = [];
    const reasonings: string[] = [];
    for (const p of payloads) {
      const { score, command, message } = await commandSuccess({
        workspaceDir,
        payload: p,
      });

      scores.push(score || 0);
      reasonings.push(message);
    }

    const sum = scores.reduce(
      (accumulator, currentValue) => accumulator + currentValue,
      0
    );
    const avg = sum / scores.length;

    return {
      testCaseId: datapoint.testCaseId,
      evaluation: {
        score: avg,
        details: {
          reasoning: reasonings.join("\n"),
        },
      },
    };
  }
);

export const commandSuccess = async (params: {
  workspaceDir: string;
  payload?: any;
}) => {
  const { workspaceDir, payload } = params;
  if (!payload) {
    return {
      score: 0,
      command: undefined,
      message: "No command provided.",
    };
  }

  const command = typeof payload === "string" ? payload : payload.command;
  const outputContains =
    typeof payload === "string" ? undefined : payload.outputContains;
  const timeout =
    typeof payload === "object" && payload.timeout ? payload.timeout : 10000; // Default 10 second timeout

  console.log(`\n--- Running evaluation command: ${command} ---\n`);
  const proc = spawn(command, {
    cwd: workspaceDir,
    stdio: ["ignore", "pipe", "pipe"],
    shell: true,
    env: {
      ...process.env,
      GENKIT_ENV: "prod",
    },
  });

  let stdout = "";
  let stderr = "";

  proc.stdout?.on("data", (data) => {
    stdout += data.toString();
    console.log("EVAL out --- ", data.toString());
  });

  proc.stderr?.on("data", (data) => {
    stderr += data.toString();
    console.log("EVAL err --- ", data.toString());
  });

  // Create a timeout promise
  const timeoutPromise = new Promise<number>((resolve) => {
    setTimeout(() => {
      proc.kill("SIGTERM"); // Try graceful termination first
      setTimeout(() => {
        if (!proc.killed) {
          proc.kill("SIGKILL"); // Force kill if still running
        }
      }, 1000);
      resolve(-1); // Return -1 to indicate timeout
    }, 20000);
  });

  // Wait for process to exit
  const exitCode = await Promise.race([
    new Promise<number>((resolve, reject) => {
      proc.on("exit", (code, signal) => {
        resolve(code ?? 0);
      });

      proc.on("error", (err) => {
        reject(err);
      });
    }),
    timeoutPromise,
  ]);

  console.log(
    `\n--- End of evaluation command: ${command} (Exit code: ${exitCode}) ---\n`
  );

  const finalOut = stdout.slice(0, 40).length > 0 ? stdout.slice(0, 40) : "N/A";
  const finalErr = stderr.slice(0, 40).length > 0 ? stdout.slice(0, 40) : "N/A";
  const cmdOutput = `\n\nSTDOUT:\n${finalOut}\n\nSTDERR:\n${finalErr}`;

  if (exitCode === -1) {
    return {
      score: 0.0,
      command,
      message: `Command '${command}' timed out after ${timeout}ms.${cmdOutput}`,
    };
  }

  if (exitCode > 0) {
    return {
      score: 0.0,
      command,
      message: `Command '${command}' exited with code ${exitCode}.${cmdOutput}`,
    };
  }

  if (!outputContains) {
    return {
      score: 1.0,
      command,
      message: `Command '${command}' was successful.${cmdOutput}`,
    };
  }

  if (stdout.includes(outputContains)) {
    return {
      score: 1.0,
      command,
      message: `Command '${command}' contained output ${JSON.stringify(
        outputContains
      )}.${cmdOutput}`,
    };
  } else {
    return {
      score: 0.0,
      command,
      message: `Command '${command}' output did not contain ${JSON.stringify(
        outputContains
      )}.${cmdOutput}`,
    };
  }
};
