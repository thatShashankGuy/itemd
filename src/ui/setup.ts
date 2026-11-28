import {
  stdin as input,
  stdout as output,
} from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import {
  ITEMD_CONFIG_VERSION,
  type ConfigurationOptions,
  type ItemDConfiguration,
  readConfiguration,
  writeConfiguration,
} from "../config/configuration.ts";
import { PROVIDER_CATALOG } from "../model/catalog.ts";
import type { EnabledProviderDefinition } from "../model/contracts.ts";

export type QuestionOptions = {
  masked?: boolean;
};

export interface TuiIO {
  readonly interrupted: boolean;
  question(
    prompt: string,
    options?: QuestionOptions,
  ): Promise<string | null>;
  write(text: string): void;
  close(): void;
}

class MaskableOutput extends Writable {
  masked = false;

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (!this.masked) {
      output.write(chunk);
    }

    callback();
  }
}

export class TerminalTuiIO implements TuiIO {
  interrupted = false;
  readonly #maskedOutput = new MaskableOutput();
  readonly #readline = createInterface({
    input,
    output: this.#maskedOutput,
    terminal: true,
  });

  constructor() {
    this.#readline.on("SIGINT", () => {
      this.interrupted = true;
      output.write("\n");
      this.#readline.close();
    });
  }

  async question(
    prompt: string,
    options: QuestionOptions = {},
  ): Promise<string | null> {
    if (this.interrupted) {
      return null;
    }

    try {
      if (!options.masked) {
        return await this.#readline.question(prompt);
      }

      output.write(prompt);
      this.#maskedOutput.masked = true;

      try {
        return await this.#readline.question("");
      } finally {
        this.#maskedOutput.masked = false;

        if (!this.interrupted) {
          output.write("\n");
        }
      }
    } catch (error: unknown) {
      if (this.interrupted) {
        return null;
      }

      throw error;
    }
  }

  write(text: string): void {
    output.write(text);
  }

  close(): void {
    this.#readline.close();
  }
}

function writeLine(io: TuiIO, text = ""): void {
  io.write(`${text}\n`);
}

async function askForIndex(
  io: TuiIO,
  prompt: string,
  choiceCount: number,
  defaultIndex = 0,
): Promise<number | null> {
  const safeDefault =
    defaultIndex >= 0 && defaultIndex < choiceCount ? defaultIndex : 0;

  while (true) {
    const answer = await io.question(
      `${prompt} [${safeDefault + 1}]: `,
    );

    if (answer === null) {
      return null;
    }

    if (answer.trim().length === 0) {
      return safeDefault;
    }

    const index = Number(answer.trim()) - 1;

    if (Number.isInteger(index) && index >= 0 && index < choiceCount) {
      return index;
    }

    writeLine(io, `Choose a number from 1 to ${choiceCount}.`);
  }
}

async function askToEnableWebSearch(
  io: TuiIO,
  defaultValue = false,
): Promise<boolean | null> {
  while (true) {
    const answer = await io.question(
      `Enable web search? [${defaultValue ? "Y/n" : "y/N"}]: `,
    );

    if (answer === null) {
      return null;
    }

    const normalized = answer.trim().toLowerCase();

    if (normalized === "") {
      return defaultValue;
    }

    if (normalized === "n" || normalized === "no") {
      return false;
    }

    if (normalized === "y" || normalized === "yes") {
      return true;
    }

    writeLine(io, "Enter yes or no.");
  }
}

async function selectProvider(
  io: TuiIO,
  defaultProviderId?: string,
): Promise<EnabledProviderDefinition | null> {
  const defaultIndex = Math.max(
    PROVIDER_CATALOG.findIndex(
      (candidate) => candidate.id === defaultProviderId && candidate.enabled,
    ),
    0,
  );

  while (true) {
    writeLine(io, "Select a provider:");

    PROVIDER_CATALOG.forEach((provider, index) => {
      const status = provider.enabled
        ? ""
        : ` — ${provider.disabledMessage}`;
      writeLine(io, `  ${index + 1}. ${provider.displayName}${status}`);
    });

    const index = await askForIndex(
      io,
      "Provider: ",
      PROVIDER_CATALOG.length,
      defaultIndex,
    );

    if (index === null) {
      return null;
    }

    const provider = PROVIDER_CATALOG[index];

    if (provider === undefined) {
      continue;
    }

    if (!provider.enabled) {
      writeLine(io, `${provider.displayName}: ${provider.disabledMessage}`);
      writeLine(io);
      continue;
    }

    return provider;
  }
}

export type SetupResult =
  | { status: "saved" }
  | { status: "cancelled" }
  | { status: "failed" };

export async function runSetup(
  io: TuiIO,
  configOptions: ConfigurationOptions = {},
): Promise<SetupResult> {
  const storedResult = await readConfiguration(configOptions);
  const stored = storedResult.ok ? storedResult.configuration : null;
  const isReconfiguration = stored !== null;

  writeLine(io, isReconfiguration ? "Update itemD configuration" : "Set up itemD");
  if (isReconfiguration) {
    writeLine(io, "Press Enter to keep the current choice or credential.");
  } else {
    writeLine(io, "Press Enter to use the default choice.");
  }
  writeLine(io);

  const provider = await selectProvider(io, stored?.provider);

  if (provider === null) {
    return { status: "cancelled" };
  }

  writeLine(io, "Select a model:");
  provider.models.forEach((model, index) => {
    const suffix = model.id === provider.defaultModel ? " (default)" : "";
    writeLine(io, `  ${index + 1}. ${model.displayName}${suffix}`);
  });
  const modelIndex = await askForIndex(
    io,
    "Model: ",
    provider.models.length,
    Math.max(
      provider.models.findIndex((candidate) => candidate.id === stored?.model),
      provider.models.findIndex(
        (candidate) => candidate.id === provider.defaultModel,
      ),
      0,
    ),
  );

  if (modelIndex === null) {
    return { status: "cancelled" };
  }

  const model = provider.models[modelIndex];

  if (model === undefined) {
    return { status: "failed" };
  }

  writeLine(io, "Select reasoning effort:");
  provider.reasoningEfforts.forEach((effort, index) => {
    const suffix = effort.id === provider.defaultEffort ? " (default)" : "";
    writeLine(io, `  ${index + 1}. ${effort.displayName}${suffix}`);
  });
  const effortIndex = await askForIndex(
    io,
    "Effort: ",
    provider.reasoningEfforts.length,
    Math.max(
      provider.reasoningEfforts.findIndex(
        (candidate) => candidate.id === stored?.effort,
      ),
      provider.reasoningEfforts.findIndex(
        (candidate) => candidate.id === provider.defaultEffort,
      ),
      0,
    ),
  );

  if (effortIndex === null) {
    return { status: "cancelled" };
  }

  const effort = provider.reasoningEfforts[effortIndex];

  if (effort === undefined) {
    return { status: "failed" };
  }

  const storedApiKey =
    stored?.provider === provider.id ? stored.apiKey : undefined;
  let apiKey = storedApiKey ?? "";

  while (true) {
    const answer = await io.question(
      storedApiKey === undefined
        ? "Model API key: "
        : "Model API key (Enter to keep current): ",
      { masked: true },
    );

    if (answer === null) {
      return { status: "cancelled" };
    }

    const submittedKey = answer.trim();

    if (submittedKey.length > 0) {
      apiKey = submittedKey;
      break;
    }

    if (storedApiKey !== undefined) {
      break;
    }

    writeLine(io, "Model API key cannot be empty.");
  }

  const webSearchEnabled = await askToEnableWebSearch(
    io,
    stored?.webSearch?.enabled ?? false,
  );

  if (webSearchEnabled === null) {
    return { status: "cancelled" };
  }

  const storedSerperApiKey =
    stored?.webSearch?.serperApiKey.length === 0
      ? undefined
      : stored?.webSearch?.serperApiKey;
  let serperApiKey = storedSerperApiKey ?? "";

  if (webSearchEnabled) {
    while (true) {
      const answer = await io.question(
        storedSerperApiKey === undefined
          ? "Serper API key: "
          : "Serper API key (Enter to keep current): ",
        { masked: true },
      );

      if (answer === null) {
        return { status: "cancelled" };
      }

      const submittedKey = answer.trim();

      if (submittedKey.length > 0) {
        serperApiKey = submittedKey;
        break;
      }

      if (storedSerperApiKey !== undefined) {
        break;
      }

      writeLine(io, "Serper API key cannot be empty.");
    }
  }

  const configuration: ItemDConfiguration = {
    version: ITEMD_CONFIG_VERSION,
    provider: provider.id,
    model: model.id,
    effort: effort.id,
    apiKey,
    webSearch: {
      enabled: webSearchEnabled,
      serperApiKey,
    },
  };

  writeLine(io);
  writeLine(io, "Setup summary:");
  writeLine(io, `  provider: ${provider.displayName}`);
  writeLine(io, `  model: ${model.displayName}`);
  writeLine(io, `  effort: ${effort.displayName}`);
  writeLine(io, `  web search: ${webSearchEnabled ? "enabled" : "disabled"}`);

  const writeResult = await writeConfiguration(
    configuration,
    configOptions,
  );

  if (!writeResult.ok) {
    writeLine(io, `[configuration error] ${writeResult.error.message}`);
    return { status: "failed" };
  }

  writeLine(io, "Configuration saved.");
  writeLine(io, `Location: ${writeResult.path}`);
  writeLine(io);

  return { status: "saved" };
}
