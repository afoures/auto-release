import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancel, log } from "@clack/prompts";
import { create_cli, create_command } from "../src/lib/cli.ts";

vi.mock("@clack/prompts", () => ({
  log: { error: vi.fn() },
  cancel: vi.fn(),
  outro: vi.fn(),
}));

const received = vi.fn();

const run_cli = create_cli({
  name: "test-cli",
  description: "Test CLI",
  commands: {
    record: create_command({
      name: "record",
      description: "Record something",
      schema: { content: { type: "string" } },
      get_context: () => ({}),
      run: async ({ args }) => {
        received(args.content);
        return { status: "success", silent: true };
      },
    }),
  },
});

const original_argv = process.argv;

function set_args(...args: string[]): void {
  process.argv = ["node", "test-cli", ...args];
}

describe("create_cli argument parsing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });

  afterEach(() => {
    process.argv = original_argv;
    vi.restoreAllMocks();
  });

  it("accepts a value starting with a dash when attached with `=`", async () => {
    set_args("record", "--content=- Add x\n\n  Body");

    await run_cli();

    expect(received).toHaveBeenCalledWith("- Add x\n\n  Body");
  });

  it.each([
    ["a detached value starting with a dash", ["--content", "- Add x"], "--content"],
    ["an unknown option", ["--nope"], "--nope"],
  ])("reports %s as a CLI error", async (_label, args, expected) => {
    set_args("record", ...args);

    await expect(run_cli()).rejects.toThrow("exit 1");

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining(expected));
    expect(cancel).toHaveBeenCalledWith("Command failed");
    expect(received).not.toHaveBeenCalled();
  });
});
