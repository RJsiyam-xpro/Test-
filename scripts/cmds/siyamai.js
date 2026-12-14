const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");

const DEFAULT_GROQ_KEY = process.env.GROQ_API_KEY || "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";

const configFile = path.join(__dirname, "cache", "siyamai_config.json");
const cmdsDir = __dirname;
const userSessions = new Map();
const pendingFileFixes = new Map();

const BRAND_MODEL_NAME = "SIYAM-NIJHUM AI";
const HEADER_BLOCK = "👑 𝐒𝐈𝐘𝐀𝐌-𝐇𝐀𝐒𝐀𝐍 👑\n───────────────";
const FOOTER_BLOCK = "───────────────\n🧚‍♀️ 𝐍𝗜𝗝𝗛𝗨𝗠 𝗖𝗛𝗔𝗧𝗕𝗢𝗧";

const IDENTITY_CORE =
  `You are ${BRAND_MODEL_NAME}, an advanced autonomous AI system. ` +
  `Respond naturally in the user's language (Bangla, Banglish, or English).`;

function wrapWithFrame(bodyText) {
  const cleanBody = String(bodyText || "").trim();
  return `${HEADER_BLOCK}\n${cleanBody}\n${FOOTER_BLOCK}`;
}

function loadStore() {
  fs.ensureFileSync(configFile);
  try {
    const raw = fs.readFileSync(configFile, "utf8").trim();
    if (!raw) {
      const initData = { apiKey: DEFAULT_GROQ_KEY };
      fs.writeFileSync(configFile, JSON.stringify(initData, null, 2));
      return initData;
    }
    return JSON.parse(raw);
  } catch {
    return { apiKey: DEFAULT_GROQ_KEY };
  }
}

function saveStore(data) {
  fs.ensureFileSync(configFile);
  fs.writeFileSync(configFile, JSON.stringify(data, null, 2));
}

function splitMessage(text, maxLen = 1900) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf("\n", maxLen);
    if (splitIdx < maxLen * 0.5) splitIdx = remaining.lastIndexOf(" ", maxLen);
    if (splitIdx <= 0) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function extractCleanCode(rawOutput) {
  let code = rawOutput.trim();
  const fenceMatch = code.match(/```(?:javascript|js)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    code = fenceMatch[1].trim();
  }
  return code;
}

function extractJsonObject(rawOutput) {
  const cleaned = rawOutput.trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

function sanitizeFileName(rawName) {
  return String(rawName || "")
    .trim()
    .toLowerCase()
    .replace(/\.js$/i, "")
    .replace(/[^a-z0-9_-]/g, "");
}

function hotLoadCommand(filePath) {
  delete require.cache[require.resolve(filePath)];
  const cmdModule = require(filePath);
  if (!cmdModule?.config?.name || typeof cmdModule.onStart !== "function") {
    throw new Error("Generated module is missing valid config.name or onStart function.");
  }

  const cmdName = cmdModule.config.name.toLowerCase();
  if (global.GoatBot?.commands) {
    global.GoatBot.commands.set(cmdName, cmdModule);
  }
  if (Array.isArray(cmdModule.config.aliases) && global.GoatBot?.aliases) {
    for (const alias of cmdModule.config.aliases) {
      global.GoatBot.aliases.set(alias.toLowerCase(), cmdName);
    }
  }
  return cmdName;
}

function hotUnloadCommand(cmdName) {
  const target = sanitizeFileName(cmdName);
  const filePath = path.join(cmdsDir, `${target}.js`);

  if (global.GoatBot?.commands) {
    const existing = global.GoatBot.commands.get(target);
    if (existing?.config?.aliases && global.GoatBot?.aliases) {
      for (const alias of existing.config.aliases) {
        global.GoatBot.aliases.delete(alias.toLowerCase());
      }
    }
    global.GoatBot.commands.delete(target);
  }

  if (fs.existsSync(filePath)) {
    delete require.cache[require.resolve(filePath)];
  }
}

async function detectUserIntent(userPrompt, activeKey) {
  const routerPrompt =
    `You are the intent classifier for ${BRAND_MODEL_NAME}. Analyze the user's message (in Bangla, Banglish, or English) and classify what action they want.\n` +
    `Return ONLY a valid JSON object with one of these exact schemas:\n` +
    `1. Create, build, make, or add a bot command/script file:\n` +
    `   {"action":"create_cmd","spec":"detailed specification of the command to build"}\n` +
    `2. Delete, remove, or unload an existing bot command:\n` +
    `   {"action":"delete_cmd","target":"command_name_without_js"}\n` +
    `3. Check or inspect an existing command file for bugs/issues:\n` +
    `   {"action":"check_file","target":"command_name_without_js"}\n` +
    `4. Fix/repair issues in a command file:\n` +
    `   {"action":"fix_file","target":"command_name_without_js","instruction":"optional specific fix instruction"}\n` +
    `5. List installed/loaded bot commands:\n` +
    `   {"action":"list_cmds"}\n` +
    `6. Normal chat, questions, or anything else:\n` +
    `   {"action":"chat"}\n` +
    `Output ONLY raw JSON. No explanation.`;

  const res = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model: "openai/gpt-oss-20b",
      messages: [
        { role: "system", content: routerPrompt },
        { role: "user", content: userPrompt }
      ],
      temperature: 0.0,
      max_tokens: 250
    },
    {
      headers: {
        Authorization: `Bearer ${activeKey}`,
        "Content-Type": "application/json"
      },
      timeout: 12000
    }
  );

  const raw = res.data?.choices?.[0]?.message?.content || "";
  return extractJsonObject(raw) || { action: "chat" };
}

async function buildAndLoadCommand(spec, activeKey) {
  const builderSystemPrompt =
    `You are ${BRAND_MODEL_NAME} Autonomous Command Compiler. ` +
    `Generate a complete, valid, production-ready Node.js GoatBot command file based on the user's specification.\n` +
    `STRICT RULES:\n` +
    `1. Output ONLY raw JavaScript code. Do NOT include markdown fences, explanations, or extra text.\n` +
    `2. Export an object with "config" and "onStart: async function ({ api, event, args, message, usersData, threadsData })".\n` +
    `3. Choose a clean lowercase alphanumeric config.name matching the requested command.\n` +
    `4. Only use Node.js built-ins (os, fs, path, crypto, util, perf_hooks, child_process, dns, tls, net) or common packages (axios, fs-extra, canvas).\n` +
    `5. Handle all errors gracefully and send error messages in English.`;

  const res = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: builderSystemPrompt },
        { role: "user", content: spec }
      ],
      temperature: 0.2,
      max_tokens: 2500
    },
    {
      headers: {
        Authorization: `Bearer ${activeKey}`,
        "Content-Type": "application/json"
      },
      timeout: 30000
    }
  );

  const rawCode = res.data?.choices?.[0]?.message?.content || "";
  const cleanCode = extractCleanCode(rawCode);

  const tempPath = path.join(cmdsDir, `_temp_auto_${Date.now()}.js`);
  await fs.outputFile(tempPath, cleanCode, "utf8");

  let parsedCmd;
  try {
    parsedCmd = require(tempPath);
  } catch (syntaxErr) {
    await fs.remove(tempPath).catch(() => {});
    throw new Error(`Syntax validation failed: ${syntaxErr.message}`);
  }

  const finalName = sanitizeFileName(parsedCmd?.config?.name || "");

  if (!finalName || typeof parsedCmd?.onStart !== "function") {
    await fs.remove(tempPath).catch(() => {});
    throw new Error("Compiled code did not export a valid GoatBot command.");
  }

  if (["siyamai", "nijhumai"].includes(finalName)) {
    await fs.remove(tempPath).catch(() => {});
    throw new Error("Core system command cannot be overwritten.");
  }

  delete require.cache[require.resolve(tempPath)];
  const finalPath = path.join(cmdsDir, `${finalName}.js`);
  await fs.move(tempPath, finalPath, { overwrite: true });

  const loadedName = hotLoadCommand(finalPath);
  return loadedName;
}

async function inspectCommandFile(targetName, activeKey) {
  const cleanTarget = sanitizeFileName(targetName);
  if (!cleanTarget) {
    return { found: false, message: "কোন ফাইল চেক করতে হবে তা বোঝা যায়নি।" };
  }

  const filePath = path.join(cmdsDir, `${cleanTarget}.js`);
  if (!fs.existsSync(filePath)) {
    return { found: false, message: `${cleanTarget}.js ফাইলটি পাওয়া যায়নি।` };
  }

  const code = await fs.readFile(filePath, "utf8");
  let syntaxIssue = null;
  try {
    new Function(code);
  } catch (err) {
    syntaxIssue = err.message;
  }

  const auditPrompt =
    `You are a strict Node.js & GoatBot code auditor. Inspect the following command file (${cleanTarget}.js).\n` +
    `Runtime/Pre-check syntax note: ${syntaxIssue || "None"}\n` +
    `Return ONLY valid JSON with this exact schema:\n` +
    `{"hasIssues":true,"summary":"short clear explanation in Bangla of any bugs, missing checks, invalid API calls, or issues found","canAutoFix":true}\n` +
    `If there are no real bugs or issues, return {"hasIssues":false,"summary":"ফাইলটিতে কোনো সমস্যা পাওয়া যায়নি।","canAutoFix":false}.\n` +
    `Output ONLY raw JSON.`;

  const res = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: auditPrompt },
        { role: "user", content: code.slice(0, 12000) }
      ],
      temperature: 0.1,
      max_tokens: 800
    },
    {
      headers: {
        Authorization: `Bearer ${activeKey}`,
        "Content-Type": "application/json"
      },
      timeout: 25000
    }
  );

  const raw = res.data?.choices?.[0]?.message?.content || "";
  const parsed = extractJsonObject(raw);

  if (!parsed) {
    if (syntaxIssue) {
      return {
        found: true,
        fileName: `${cleanTarget}.js`,
        hasIssues: true,
        summary: `সিনট্যাক্স সমস্যা পাওয়া গেছে: ${syntaxIssue}`
      };
    }
    return {
      found: true,
      fileName: `${cleanTarget}.js`,
      hasIssues: false,
      summary: "ফাইলটিতে কোনো সমস্যা পাওয়া যায়নি।"
    };
  }

  return {
    found: true,
    fileName: `${cleanTarget}.js`,
    hasIssues: Boolean(parsed.hasIssues || syntaxIssue),
    summary: parsed.summary || (syntaxIssue ? `সিনট্যাক্স সমস্যা: ${syntaxIssue}` : "ফাইলটিতে কোনো সমস্যা পাওয়া যায়নি।")
  };
}

async function fixAndHotReloadCommand(targetName, fixInstruction, activeKey) {
  const cleanTarget = sanitizeFileName(targetName);
  if (!cleanTarget) {
    throw new Error("Invalid file name.");
  }

  const filePath = path.join(cmdsDir, `${cleanTarget}.js`);
  if (!fs.existsSync(filePath)) {
    throw new Error("Target command file does not exist.");
  }

  const existingCode = await fs.readFile(filePath, "utf8");

  const repairPrompt =
    `You are ${BRAND_MODEL_NAME} Autonomous Code Repair Engine. ` +
    `Fix all bugs, syntax issues, runtime errors, and problems in this GoatBot command file while preserving its intended functionality.\n` +
    `STRICT RULES:\n` +
    `1. Output ONLY raw JavaScript code. Do NOT include markdown fences or explanations.\n` +
    `2. Keep valid GoatBot structure ("config" and "onStart").\n` +
    `3. Ensure there are no syntax errors or unhandled promise rejections.`;

  const userPayload = fixInstruction
    ? `Fix instruction: ${fixInstruction}\n\nExisting code (${cleanTarget}.js):\n${existingCode}`
    : `Fix all problems in this code (${cleanTarget}.js):\n${existingCode}`;

  const res = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: repairPrompt },
        { role: "user", content: userPayload }
      ],
      temperature: 0.15,
      max_tokens: 3000
    },
    {
      headers: {
        Authorization: `Bearer ${activeKey}`,
        "Content-Type": "application/json"
      },
      timeout: 30000
    }
  );

  const repairedCode = extractCleanCode(res.data?.choices?.[0]?.message?.content || "");
  const tempPath = path.join(cmdsDir, `_temp_fix_${Date.now()}.js`);
  await fs.outputFile(tempPath, repairedCode, "utf8");

  let parsedCmd;
  try {
    parsedCmd = require(tempPath);
  } catch (syntaxErr) {
    await fs.remove(tempPath).catch(() => {});
    throw new Error(`Repaired code syntax error: ${syntaxErr.message}`);
  }

  if (!parsedCmd?.config?.name || typeof parsedCmd?.onStart !== "function") {
    await fs.remove(tempPath).catch(() => {});
    throw new Error("Repaired module is missing valid config or onStart.");
  }

  delete require.cache[require.resolve(tempPath)];
  await fs.move(tempPath, filePath, { overwrite: true });

  if (["siyamai", "nijhumai"].includes(cleanTarget)) {
    delete require.cache[require.resolve(filePath)];
    return cleanTarget;
  }

  return hotLoadCommand(filePath);
}

module.exports = {
  config: {
    name: "siyamai",
    aliases: ["nijhumai"],
    version: "99.0",
    author: "SIYAM-HASAN",
    countDown: 2,
    role: 0,
    shortDescription: {
      en: "SIYAM-NIJHUM Autonomous AI Command Manager",
      bn: "SIYAM-NIJHUM স্বয়ংক্রিয় AI ও কমান্ড ম্যানেজার"
    },
    longDescription: {
      en: "Chats naturally, builds and hot-loads commands, deletes commands, and checks or live-fixes command files",
      bn: "স্বাভাবিক ভাষায় চ্যাট করে, কমান্ড বানিয়ে লাইভ লোড করে, ডিলিট করে এবং ফাইল চেক করে লাইভ ঠিক করে"
    },
    category: "ai",
    guide: {
      en:
        "{pn} <message> — chat, create/delete commands, or check/fix files naturally\n" +
        "{pn} clear — reset chat memory\n" +
        "{pn} setkey <gsk_...> — set Groq API key (Bot Admin)",
      bn:
        "{pn} <মেসেজ> — চ্যাট করুন, কমান্ড বানান/ডিলিট করুন অথবা ফাইল চেক ও লাইভ ফিক্স করুন\n" +
        "{pn} clear — চ্যাট মেমোরি রিসেট করুন\n" +
        "{pn} setkey <gsk_...> — API Key সেট করুন (বট অ্যাডমিন)"
    }
  },

  onStart: async function ({ api, event, args, message, role }) {
    const { senderID, messageID, messageReply } = event;
    const uid = String(senderID);
    const store = loadStore();
    const sub = (args[0] || "").toLowerCase();

    if (sub === "clear" || sub === "reset") {
      userSessions.delete(uid);
      pendingFileFixes.delete(uid);
      return message.reply(wrapWithFrame("🧹 মেমোরি ক্লিয়ার করা হয়েছে।"));
    }

    if (sub === "setkey") {
      if (api.unsendMessage) api.unsendMessage(messageID).catch(() => {});
      if (role < 2) {
        return message.reply(wrapWithFrame("ব্যর্থ ❌"));
      }
      const newKey = (args[1] || "").trim();
      if (!newKey || !newKey.startsWith("gsk_")) {
        return message.reply(wrapWithFrame("ব্যর্থ ❌"));
      }
      store.apiKey = newKey;
      saveStore(store);
      return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
    }

    let userPrompt = args.join(" ").trim();

    if (messageReply && messageReply.body) {
      const repliedText = messageReply.body.trim();
      userPrompt = userPrompt
        ? `[Context from replied message: "${repliedText}"]\n\nUser request: ${userPrompt}`
        : `Analyze and respond to this message:\n"${repliedText}"`;
    }

    if (!userPrompt) {
      return message.reply(
        wrapWithFrame(
          `⚡ ${BRAND_MODEL_NAME}\n` +
          `কমান্ড: siyamai / nijhumai\n` +
          `যেকোনো প্রশ্ন করুন, নতুন কমান্ড বানাতে/ডিলিট করতে বলুন অথবা ফাইল চেক ও লাইভ ঠিক করান।`
        )
      );
    }

    const activeKey =
      store.apiKey && store.apiKey !== "YOUR_GROQ_API_KEY_HERE"
        ? store.apiKey
        : DEFAULT_GROQ_KEY;

    if (!activeKey || activeKey === "YOUR_GROQ_API_KEY_HERE") {
      return message.reply(wrapWithFrame("ব্যর্থ ❌"));
    }

    const startTime = Date.now();

    try {
      const pendingTarget = pendingFileFixes.get(uid);
      const fixApproveRegex = /^(হ্যাঁ|ঠিক করে দাও|ফিক্স করে দাও|ওইখানেই ঠিক করে দাও|fix it|fix|yes|do it|ঠিক করো|সমাধান করো)/i;

      if (pendingTarget && fixApproveRegex.test(userPrompt)) {
        if (role < 2) {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
        try {
          await fixAndHotReloadCommand(pendingTarget, userPrompt, activeKey);
          pendingFileFixes.delete(uid);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
      }

      const intent = await detectUserIntent(userPrompt, activeKey);

      if (intent.action === "create_cmd") {
        if (role < 2) {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
        try {
          const spec = intent.spec || userPrompt;
          await buildAndLoadCommand(spec, activeKey);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
      }

      if (intent.action === "delete_cmd") {
        if (role < 2) {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
        const rawTarget = sanitizeFileName(intent.target || "");
        if (!rawTarget || ["siyamai", "nijhumai", "help", "cmd"].includes(rawTarget)) {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
        const targetPath = path.join(cmdsDir, `${rawTarget}.js`);
        if (!fs.existsSync(targetPath)) {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
        try {
          hotUnloadCommand(rawTarget);
          await fs.remove(targetPath);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
      }

      if (intent.action === "check_file") {
        const targetName = sanitizeFileName(intent.target || pendingTarget || "");
        const checkResult = await inspectCommandFile(targetName, activeKey);

        if (!checkResult.found) {
          return message.reply(wrapWithFrame(checkResult.message));
        }

        if (checkResult.hasIssues) {
          pendingFileFixes.set(uid, sanitizeFileName(targetName));
          return message.reply(
            wrapWithFrame(
              `হ্যাঁ, ${checkResult.fileName} ফাইলে এই সমস্যা পাইছি:\n` +
              `${checkResult.summary}\n\n` +
              `বলে দিন ঠিক করে দিতে, তাহলে এখানেই লাইভ ঠিক করে দিচ্ছি।`
            )
          );
        }

        pendingFileFixes.delete(uid);
        return message.reply(wrapWithFrame(`${checkResult.fileName}: ${checkResult.summary}`));
      }

      if (intent.action === "fix_file") {
        if (role < 2) {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
        const targetName = sanitizeFileName(intent.target || pendingTarget || "");
        if (!targetName) {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
        try {
          await fixAndHotReloadCommand(targetName, intent.instruction || userPrompt, activeKey);
          pendingFileFixes.delete(uid);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("ব্যর্থ ❌"));
        }
      }

      if (intent.action === "list_cmds") {
        const files = (await fs.readdir(cmdsDir))
          .filter((f) => f.endsWith(".js") && !f.startsWith("_temp"))
          .map((f) => f.replace(/\.js$/, ""))
          .sort();

        return message.reply(
          wrapWithFrame(
            `📂 𝐈𝐍𝐒𝐓𝐀𝐋𝐋𝐄𝐃 𝐂𝐎𝐌𝐌𝐀𝐍𝐃𝐒 (${files.length})\n` +
            `${files.join(", ")}`
          )
        );
      }

      const history = userSessions.get(uid) || [];

      const messagesPayload = [
        {
          role: "system",
          content: `${IDENTITY_CORE} Be sharp, accurate, helpful, and natural without unnecessary fluff.`
        },
        ...history.slice(-10),
        { role: "user", content: userPrompt }
      ];

      const res = await axios.post(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          model: "openai/gpt-oss-120b",
          messages: messagesPayload,
          temperature: 0.7,
          max_tokens: 1800
        },
        {
          headers: {
            Authorization: `Bearer ${activeKey}`,
            "Content-Type": "application/json"
          },
          timeout: 25000
        }
      );

      const replyContent = res.data?.choices?.[0]?.message?.content?.trim();
      if (!replyContent) {
        return message.reply(wrapWithFrame("ব্যর্থ ❌"));
      }

      const latencyMs = Date.now() - startTime;

      const updatedHistory = [
        ...history,
        { role: "user", content: userPrompt },
        { role: "assistant", content: replyContent }
      ].slice(-10);
      userSessions.set(uid, updatedHistory);

      const framedFullText = wrapWithFrame(`⚡ ${latencyMs}ms\n\n${replyContent}`);
      const chunks = splitMessage(framedFullText, 1900);
      for (const chunk of chunks) {
        await message.reply(chunk);
      }
    } catch (err) {
      const status = err.response?.status;
      const apiMsg = err.response?.data?.error?.message || err.message;
      if (status === 401) {
        return message.reply(wrapWithFrame("❌ Invalid API Key. Update it with `siyamai setkey gsk_...`."));
      }
      if (status === 429) {
        return message.reply(wrapWithFrame("⏳ Rate limit reached. Please wait a few seconds and try again."));
      }
      return message.reply(wrapWithFrame(`❌ Error: ${apiMsg}`));
    }
  }
};
