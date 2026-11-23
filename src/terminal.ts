import readline from "node:readline/promises";

export const realAsk = async (prompt: string): Promise<string> => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
};

export const realIsTTY = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);
