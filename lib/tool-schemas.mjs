/**
 * Canonical tool schema definitions for the shared ACP stdio MCP server (`ask-mcp.mjs`, via `toMcpTool`).
 */

export const ASK_USER_DEF = {
  name: 'ask_user',
  description:
    'Pop up interactive question cards in the Kim OS web UI. Always output detailed background summaries, findings, or explanations in the main chat response BEFORE calling ask_user — keep the question card itself concise (short question + clear options, avoid pasting long summaries into the card). For one question use question/options. When several questions are already known, always pass them together in the questions array.',
  parameters: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'Concise, direct question ending with a question mark (1-2 short sentences). Put lengthy background or summaries in the main chat panel instead of stuffing them into the card.',
      },
      header: {
        type: 'string',
        description: 'Short card header title within 12 characters.',
      },
      body: {
        type: 'string',
        description: 'Optional brief 1-sentence clarification only if strictly needed; keep empty when background is already explained in the main chat panel.',
      },
      multi_select: {
        type: 'boolean',
        description: 'Allow selecting multiple options when true.',
      },
      options: {
        type: 'array',
        description: 'Recommended 2 to 8 option items with label and optional description; may be omitted or empty for open-ended free-text input.',
        minItems: 0,
        maxItems: 8,
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['label'],
        },
      },
      questions: {
        type: 'array',
        description: 'Optional list of concise questions (each with short question, optional header, brief optional body, multi_select, options) when asking multiple questions at once. Put long background summaries in the main chat response first.',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string' },
            header: { type: 'string' },
            body: { type: 'string' },
            multi_select: { type: 'boolean' },
            multiSelect: { type: 'boolean' },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['label'],
              },
            },
          },
          required: ['question'],
        },
      },
    },
    required: [],
  },
};

export const EXIT_PLAN_MODE_DEF = {
  name: 'exit_plan_mode',
  description:
    'Submit the completed implementation plan to the user for approval before making any code edits or running write commands. Call this when your plan is ready in Plan Mode.',
  parameters: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'Short plan title (under 40 chars).',
      },
      plan: {
        type: 'string',
        description: 'Complete implementation plan in Markdown (goals, steps, target modules, verification, risks). Required so the approval card displays the full plan clearly.',
      },
    },
    required: ['plan'],
  },
};

export const READ_SESSION_DEF = {
  name: 'read_session',
  description:
    'Read another conversation session by its Session ID (UUID) from Kim OS, including archived sessions. Useful when the user pastes a Session ID or asks to review/continue another conversation.',
  parameters: {
    type: 'object',
    properties: {
      session_id: {
        type: 'string',
        description: 'The Session ID (UUID or 8+ char prefix) copied from the session menu.',
      },
      max_turns: {
        type: 'integer',
        description: 'Max number of turns to return (default 20, max 60).',
      },
      from_turn: {
        type: 'integer',
        description: 'Optional 0-based turn index to start reading from; omit to read the latest turns.',
      },
      query: {
        type: 'string',
        description: 'Optional keyword filter to search matching turns within that session.',
      },
    },
    required: ['session_id'],
  },
};

export const SUBAGENT_DEFS = [
  {
    name: 'subagent_run',
    description:
      'Launch one or multiple independent subagents in the background (returns agent_id immediately in milliseconds, just like invoke_subagent; never blocks). Omit the model parameter to use the user\'s configured default subagent model. For multiple independent tasks, either pass `tasks: [...]` in a single subagent_run call to fan out all of them at once, or emit multiple subagent_run calls in the same turn. Do NOT poll — once all subagents are launched, end your turn and the gateway will automatically wait for all of them and deliver their full results back to you. Set run_in_background=false only if you strictly need a single short synchronous call to block.',
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'Short 3-8 word task summary displayed on the subagent card title (for single-task mode).',
        },
        prompt: {
          type: 'string',
          description: 'Concise, focused standalone task prompt for the subagent (for single-task mode).',
        },
        tasks: {
          type: 'array',
          description: 'Optional batch mode: launch multiple independent subagents in parallel in a single call (shared workspace, no git worktree isolation — avoid concurrent edits to the same files). Each item supports { description, prompt, model?, thinking?, cwd? }.',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              prompt: { type: 'string' },
              model: { type: 'string' },
              thinking: { type: 'string' },
              cwd: { type: 'string' },
            },
            required: ['description', 'prompt'],
          },
        },
        model: {
          type: 'string',
          description: 'Optional model ID or alias override (e.g. "kimi", "minimax", "gemini"). Omit to use the user-configured subagent default model; if an unrecognized model is passed, the error returns the full list of available models.',
        },
        thinking: {
          type: 'string',
          description: 'Optional thinking effort level override (e.g. "off", "minimal", "low", "medium", "high", "xhigh", "max", or a model-specific level such as "default"). Unsupported levels automatically fall back to the nearest supported level.',
        },
        run_in_background: {
          type: 'boolean',
          description: 'Default true (non-blocking background launch, returns agent_id immediately; gateway auto-delivers results when all finish). Set false only if you explicitly want to block waiting for completion.',
        },
        cwd: {
          type: 'string',
          description: 'Optional target workspace directory override (defaults to current session workspace).',
        },
      },
    },
  },
];

export const FLOW_BRIDGE_DEFS = [
  {
    name: 'flow_status',
    description:
      'Check whether the embedded Google Flow bridge is ready (desktop web tab online, extension version, active/recent jobs), OR query/wait for a specific background job by job_id. For slow >2.5min video jobs, call flow_status({ job_id, wait: true }) to wait in safe <145s chunks until completed and retrieve savedFiles.',
    parameters: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Optional jobId returned by flow_generate to inspect or wait for that specific job (active or recently completed).',
        },
        wait: {
          type: 'boolean',
          description: 'When job_id is given, set true to wait up to timeout_ms (max 145000ms per call) for the job to finish before returning.',
        },
        cancel: {
          type: 'boolean',
          description: 'When job_id is given, set true to cancel a stuck background Flow job and free the queue.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional wait budget in ms when wait=true (default 120000, max 145000 per call so MCP never times out).',
        },
      },
      required: [],
    },
  },
  {
    name: 'flow_inspect',
    description:
      'Perform a read-only DOM inspection of the embedded Google Flow iframe inside the user\'s logged-in browser (URL, login/project/CAPTCHA state, prompt inputs, mode buttons, generate buttons, and visible generated media). Runs silently in the background by default.',
    parameters: {
      type: 'object',
      properties: {
        show_window: {
          type: 'boolean',
          description: 'Set true to open the Google Flow modal visibly while inspecting; default false (runs in background).',
        },
        probe: {
          type: 'boolean',
          description: 'Set true to run a non-submitting interactive UI probe (inspects Agent settings, "/" direct-prompt menu, settings pill controls, and media card download/4K menu).',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional timeout in milliseconds (default 25000).',
        },
      },
      required: [],
    },
  },
  {
    name: 'flow_generate',
    description:
      'Directly invoke the embedded Google Flow inside the user\'s logged-in Kim OS browser tab to generate an image or video and automatically download and save the output into the current workspace (default: flow-outputs/). Defaults to count=1 (x1) to save credits and imposes NO background timeout limit (waits until Flow finishes, errors, or is cancelled via flow_status({ job_id, cancel: true })). Pass wait=false to return jobId immediately without blocking; even when wait=true (default), slow jobs (>145s) safely hand off as status="running" with jobId instead of timing out—then call flow_status({ job_id, wait: true }) to collect savedFiles.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['image', 'video'],
          description: 'Generation target type: "image" (Nano Banana / Imagen) or "video" (Veo / Omni).',
        },
        prompt: {
          type: 'string',
          description: 'Complete generation prompt to send into Google Flow.',
        },
        aspect_ratio: {
          type: 'string',
          description: 'Optional aspect ratio hint (e.g. "16:9", "9:16", "1:1").',
        },
        resolution: {
          type: 'string',
          enum: ['1k', '2k', '4k'],
          description: 'Optional target image resolution tier ("1k", "2k", or "4k"). When "2k" or "4k" is requested, selects it in Flow settings and/or triggers Flow high-res/4K download & upscale automatically.',
        },
        model: {
          type: 'string',
          description: 'Optional model preference label (e.g. "Nano Banana", "Omni 1.2 Flash", "Veo 3.1 Lite").',
        },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Number of outputs to generate per submission (1-4; defaults to 1 / x1 to save credits).',
        },
        reference_images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of local image paths (workspace-relative or absolute, up to 4 files) to attach as reference/start-frame images.',
        },
        output_dir: {
          type: 'string',
          description: 'Optional workspace-relative directory where generated media files will be saved (default "flow-outputs").',
        },
        output_name: {
          type: 'string',
          description: 'Optional base filename (without extension) for the saved media file.',
        },
        wait: {
          type: 'boolean',
          description: 'Set false to dispatch and return jobId immediately without blocking (recommended for slow dialogue videos); default true waits up to 145s and hands off cleanly as status="running" if still generating.',
        },
        show_window: {
          type: 'boolean',
          description: 'Set true to display the Google Flow modal while generating; default false (runs silently in background with green breathing dot on the Flow button).',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional total background deadline in ms (default 0 = unlimited; waits until Flow finishes, errors, or is cancelled via flow_status({ job_id, cancel: true })).',
        },
      },
      required: ['mode', 'prompt'],
    },
  },
];

export const GEMINI_BRIDGE_DEFS = [
  {
    name: 'gemini_status',
    description:
      'Check whether the embedded Gemini Web bridge is ready (desktop web tab online, extension version, active/recent jobs), OR query/wait/cancel a specific background Gemini Web job by job_id. For slow >2.5min Task/Agent jobs, call gemini_status({ job_id, wait: true }) to wait in safe <145s chunks until completed and retrieve responseText.',
    parameters: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Optional jobId returned by gemini_run to inspect, wait for, or cancel that specific job.',
        },
        wait: {
          type: 'boolean',
          description: 'When job_id is given, set true to wait up to timeout_ms (max 145000ms per call) for the job to finish before returning.',
        },
        cancel: {
          type: 'boolean',
          description: 'When job_id is given, set true to cancel a running background Gemini Web job and free the queue.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional wait budget in ms when wait=true (default 120000, max 145000 per call so MCP never times out).',
        },
      },
      required: [],
    },
  },
  {
    name: 'gemini_inspect',
    description:
      'Perform a read-only DOM inspection of the embedded Gemini Web (gemini.google.com) iframe inside the user\'s logged-in browser (URL, login/CAPTCHA state, current mode & available mode pills such as Chat/Tasks/Agent, current model, composer readiness, and latest response snippet). Pass probe=true to temporarily open the model picker menu and Thinking Level submenu to enumerate all selectable models and thinking levels without submitting anything.',
    parameters: {
      type: 'object',
      properties: {
        show_window: {
          type: 'boolean',
          description: 'Set true to open the Gemini Web modal visibly while inspecting; default false (runs silently in background).',
        },
        probe: {
          type: 'boolean',
          description: 'Set true to open the model switcher popover read-only and list all available models on this account.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional timeout in milliseconds (default 25000).',
        },
      },
      required: [],
    },
  },
  {
    name: 'gemini_run',
    description:
      'Directly invoke the embedded Gemini Web app (gemini.google.com) inside the user\'s logged-in Kim OS browser tab with self-selected model and Chat or Task/Agent mode, then return the final response text and conversationUrl. Imposes NO background timeout limit by default; pass wait=false to return jobId immediately, or keep wait=true (default) which waits up to 145s and hands off cleanly as status="running" with jobId if a Task/Agent run is still working.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Complete prompt or task instruction to send into Gemini Web.',
        },
        mode: {
          type: 'string',
          enum: ['chat', 'task', 'agent'],
          description: 'Execution mode in Gemini Web: "chat" (对话/聊天, default), "task" (任务), or "agent" (任务/Agent 模式).',
        },
        model: {
          type: 'string',
          description: 'Optional model label/alias to select in Gemini Web model picker (e.g. "Carbon", "Neon", "Helium", "4 Carbon", "4 Neon", "4 Hydrogen", "自动", "Pro", "Thinking", or exact label from gemini_inspect({ probe: true })). Omit to keep current model.',
        },
        thinking: {
          type: 'string',
          description: 'Optional thinking level to select in Gemini Web\'s Thinking Level submenu (e.g. "off", "low", "medium", "high", "max", "auto", or Chinese/English label such as "最高", "高", "中", "低", "关闭"). Gracefully falls back to default when the active mode/model (e.g. Task mode or Auto) has no thinking submenu.',
        },
        new_chat: {
          type: 'boolean',
          description: 'Whether to start a fresh conversation before sending (default true; automatically false when conversation_url is provided). Set false to follow up in the currently open Gemini Web chat.',
        },
        conversation_url: {
          type: 'string',
          description: 'Optional https://gemini.google.com/app/... URL from a previous gemini_run to continue that specific thread.',
        },
        wait: {
          type: 'boolean',
          description: 'Set false to dispatch and return jobId immediately without blocking; default true waits up to 145s and hands off cleanly as status="running" if still executing.',
        },
        show_window: {
          type: 'boolean',
          description: 'Set true to display the Gemini Web modal while running; default false (runs silently in background with green breathing dot on the Gemini button).',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional total background deadline in ms (default 0 = unlimited; waits until Gemini finishes, errors, or is cancelled via gemini_status({ job_id, cancel: true })).',
        },
      },
      required: ['prompt'],
    },
  },
];

export const NOTIFY_USER_DEF = {
  name: 'notify_user',
  description:
    'Show the end user a brief mid-task progress card in the web UI without ending your turn; returns immediately. Write title as a plain-text one-line headline under 60 chars, and message with a short summary plus concise bullets (<1000 chars). Do not ask questions or replace the final summary.',
  parameters: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'One-line plain-text headline of the milestone/conclusion in the user\'s language (under 60 chars).',
      },
      message: {
        type: 'string',
        description: 'Concise progress details in the user\'s language: short summary followed by key bullets (light Markdown, under ~1000 chars).',
      },
    },
    required: ['title', 'message'],
  },
};

function toMcpTool(def) {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.parameters,
  };
}

export function toFunctionTool(def) {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters,
  };
}

function getSubagentDefs() {
  return SUBAGENT_DEFS;
}

export function listMcpServerTools({ noSubagents = false, crossSessionEnabled = true } = {}) {
  const defs = noSubagents
    ? [
        ASK_USER_DEF,
        ...(crossSessionEnabled ? [READ_SESSION_DEF] : []),
      ]
    : [
        ASK_USER_DEF,
        ...(crossSessionEnabled ? [READ_SESSION_DEF] : []),
        NOTIFY_USER_DEF,
        EXIT_PLAN_MODE_DEF,
        ...FLOW_BRIDGE_DEFS,
        ...GEMINI_BRIDGE_DEFS,
        ...getSubagentDefs(),
      ];
  return defs.map(toMcpTool);
}
