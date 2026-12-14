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
const PROTECTED_CMDS = ["siyamai", "nijhumai", "help", "cmd"];

const IDENTITY_CORE =
  `You are ${BRAND_MODEL_NAME}, an advanced autonomous AI system for GoatBot. ` +
  `Respond naturally, concisely, and clearly in the user's language (Bangla, Banglish, or English). ` +
  `Never generate huge walls of text unless explicitly asked.`;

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
    throw new Error("Invalid GoatBot module structure.");
  }

  const cmdName = cmdModule.config.name.toLowerCase();
  if (global.GoatBot?.commands) {
    const oldCmd = global.GoatBot.commands.get(cmdName);
    if (oldCmd?.config?.aliases && global.GoatBot?.aliases) {
      for (const oldAlias of oldCmd.config.aliases) {
        global.GoatBot.aliases.delete(oldAlias.toLowerCase());
      }
    }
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
    `You are the intent classifier for ${BRAND_MODEL_NAME} on a Node.js GoatBot server.\n` +
    `Analyze the user's message (in Bangla, Banglish, or English) and return ONLY a valid JSON object matching one of these exact schemas:\n` +
    `1. Create, build, make, or add a new bot command file:\n` +
    `   {"action":"create_cmd","name":"optional_command_name","spec":"detailed specification of the command"}\n` +
    `2. Delete, remove, or unload an existing bot command:\n` +
    `   {"action":"delete_cmd","target":"command_name_without_js"}\n` +
    `3. Check ALL command files in the folder to find which files have problems/errors:\n` +
    `   {"action":"check_all_files"}\n` +
    `4. Check or inspect ONE specific command file for problems/errors:\n` +
    `   {"action":"check_file","target":"command_name_without_js"}\n` +
    `5. Fix, repair, or update a specific command file directly (including requests like "if X has any issue, fix it"):\n` +
    `   {"action":"fix_file","target":"command_name_without_js","instruction":"specific fix or update instruction"}\n` +
    `6. Reload one or all existing command files into live memory:\n` +
    `   {"action":"reload_cmd","target":"command_name_or_all"}\n` +
    `7. List installed command files:\n` +
    `   {"action":"list_cmds"}\n` +
    `8. Normal chat, questions, or anything else:\n` +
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

async function buildAndLoadCommand(spec, preferredName, activeKey) {
  const nameHint = sanitizeFileName(preferredName);
  const builderSystemPrompt =
    `You are ${BRAND_MODEL_NAME} Autonomous GoatBot Command Compiler (Node.js).\n` +
    `Generate a complete, valid, production-ready Node.js GoatBot v2 command file.\n` +
    `STRICT RULES:\n` +
    `1. Output ONLY raw JavaScript code. NEVER output Python, markdown fences, or explanations.\n` +
    `2. Export module.exports = { config: { name, aliases, version, author: "SIYAM-HASAN", countDown, role, shortDescription, longDescription, category, guide }, onStart: async function ({ api, event, args, message, usersData, threadsData }) {} }.\n` +
    `3. If interactive reply selection is needed, also include onReply: async function ({ api, event, message, Reply }) and register global.GoatBot.onReply.set(sentMsg.messageID, { commandName: this.config.name, messageID: sentMsg.messageID, author: event.senderID, ... }).\n` +
    `4. Wrap all user-facing bot replies with header "👑 𝐒𝐈𝐘𝐀𝐌-𝐇𝐀𝐒𝐀𝐍 👑\\n───────────────\\n" and footer "\\n───────────────\\n🧚‍♀️ 𝐍𝗜𝗝𝗛𝗨𝗠 𝗖𝗛𝗔𝗧𝗕𝗢𝗧".\n` +
    `5. ${nameHint ? `Use config.name = "${nameHint}".` : "Choose a clean lowercase alphanumeric config.name."}\n` +
    `6. Only use Node.js built-ins or common packages (axios, fs-extra, canvas).\n` +
    `7. Handle all errors cleanly with try/catch.`;

  const res = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: builderSystemPrompt },
        { role: "user", content: spec }
      ],
      temperature: 0.2,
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

  const rawCode = res.data?.choices?.[0]?.message?.content || "";
  const cleanCode = extractCleanCode(rawCode);

  const tempPath = path.join(cmdsDir, `_temp_auto_${Date.now()}.js`);
  await fs.outputFile(tempPath, cleanCode, "utf8");

  let parsedCmd;
  try {
    parsedCmd = require(tempPath);
  } catch (syntaxErr) {
    await fs.remove(tempPath).catch(() => {});
    throw new Error(`Syntax error: ${syntaxErr.message}`);
  }

  const finalName = nameHint || sanitizeFileName(parsedCmd?.config?.name || "");

  if (!finalName || typeof parsedCmd?.onStart !== "function") {
    await fs.remove(tempPath).catch(() => {});
    throw new Error("Invalid GoatBot command export.");
  }

  if (PROTECTED_CMDS.includes(finalName)) {
    await fs.remove(tempPath).catch(() => {});
    throw new Error("Protected command cannot be overwritten.");
  }

  delete require.cache[require.resolve(tempPath)];
  const finalPath = path.join(cmdsDir, `${finalName}.js`);
  await fs.move(tempPath, finalPath, { overwrite: true });

  return hotLoadCommand(finalPath);
}

function quickStaticCheckFile(filePath) {
  const fileName = path.basename(filePath);
  try {
    const code = fs.readFileSync(filePath, "utf8");
    new Function(code);
    delete require.cache[require.resolve(filePath)];
    const mod = require(filePath);
    if (!mod || typeof mod !== "object") {
      return { fileName, hasIssue: true, reason: "module.exports সঠিক অবজেক্ট নয়।" };
    }
    if (!mod.config || !mod.config.name) {
      return { fileName, hasIssue: true, reason: "config বা config.name অনুপস্থিত।" };
    }
    if (typeof mod.onStart !== "function") {
      return { fileName, hasIssue: true, reason: "onStart ফাংশন পাওয়া যায়নি।" };
    }
    return { fileName, hasIssue: false, reason: "" };
  } catch (err) {
    return { fileName, hasIssue: true, reason: err.message };
  }
}

async function scanAllCommandFiles() {
  const files = (await fs.readdir(cmdsDir))
    .filter((f) => f.endsWith(".js") && !f.startsWith("_temp"))
    .sort();

  const brokenFiles = [];
  for (const file of files) {
    const fullPath = path.join(cmdsDir, file);
    const res = quickStaticCheckFile(fullPath);
    if (res.hasIssue) {
      brokenFiles.push(file);
    }
  }
  return brokenFiles;
}

async function inspectSingleFileConcise(targetName, activeKey) {
  const cleanTarget = sanitizeFileName(targetName);
  if (!cleanTarget) {
    return { found: false, message: "কোন ফাইল চেক করতে হবে তার নাম দিন।" };
  }

  const filePath = path.join(cmdsDir, `${cleanTarget}.js`);
  if (!fs.existsSync(filePath)) {
    return { found: false, message: `${cleanTarget}.js ফাইলটি পাওয়া যায়নি।` };
  }

  const staticRes = quickStaticCheckFile(filePath);
  if (staticRes.hasIssue) {
    return {
      found: true,
      fileName: `${cleanTarget}.js`,
      hasIssues: true,
      summary: staticRes.reason
    };
  }

  const code = await fs.readFile(filePath, "utf8");
  const auditPrompt =
    `You are a concise GoatBot Node.js bug detector. Inspect ${cleanTarget}.js.\n` +
    `Return ONLY valid JSON: {"hasIssues":true,"summary":"max 2 short sentences in simple Bangla explaining the exact bug"}\n` +
    `If no real bug exists, return {"hasIssues":false,"summary":"কোনো সমস্যা পাওয়া যায়নি।"}.\n` +
    `Do NOT write long explanations or code blocks.`;

  const res = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: auditPrompt },
        { role: "user", content: code.slice(0, 12000) }
      ],
      temperature: 0.1,
      max_tokens: 300
    },
    {
      headers: {
        Authorization: `Bearer ${activeKey}`,
        "Content-Type": "application/json"
      },
      timeout: 20000
    }
  );

  const parsed = extractJsonObject(res.data?.choices?.[0]?.message?.content || "");
  if (!parsed) {
    return {
      found: true,
      fileName: `${cleanTarget}.js`,
      hasIssues: false,
      summary: "কোনো সমস্যা পাওয়া যায়নি।"
    };
  }

  return {
    found: true,
    fileName: `${cleanTarget}.js`,
    hasIssues: Boolean(parsed.hasIssues),
    summary: parsed.summary || "কোনো সমস্যা পাওয়া যায়নি।"
  };
}

async function fixAndHotReloadCommand(targetName, fixInstruction, activeKey) {
  const cleanTarget = sanitizeFileName(targetName);
  if (!cleanTarget) {
    throw new Error("Invalid file name.");
  }

  const filePath = path.join(cmdsDir, `${cleanTarget}.js`);
  if (!fs.existsSync(filePath)) {
    throw new Error("File not found.");
  }

  const existingCode = await fs.readFile(filePath, "utf8");

  const repairPrompt =
    `You are ${BRAND_MODEL_NAME} Autonomous GoatBot Repair Engine (Node.js).\n` +
    `Fix all syntax errors, runtime bugs, missing imports, invalid API calls, or requested issues in this GoatBot command file.\n` +
    `STRICT RULES:\n` +
    `1. Output ONLY raw JavaScript code. No markdown fences, no comments, no explanations.\n` +
    `2. Preserve valid GoatBot structure ("config" and "onStart", plus "onReply" if used).\n` +
    `3. Ensure clean error handling so the bot never crashes.`;

  const userPayload = fixInstruction
    ? `Task: ${fixInstruction}\n\nFile (${cleanTarget}.js):\n${existingCode}`
    : `Fix all bugs in ${cleanTarget}.js:\n${existingCode}`;

  const res = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: repairPrompt },
        { role: "user", content: userPayload }
      ],
      temperature: 0.15,
      max_tokens: 3500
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
    throw new Error(`Repaired syntax invalid: ${syntaxErr.message}`);
  }

  if (!parsedCmd?.config?.name || typeof parsedCmd?.onStart !== "function") {
    await fs.remove(tempPath).catch(() => {});
    throw new Error("Repaired export invalid.");
  }

  delete require.cache[require.resolve(tempPath)];
  await fs.move(tempPath, filePath, { overwrite: true });

  if (["siyamai", "nijhumai"].includes(cleanTarget)) {
    delete require.cache[require.resolve(filePath)];
    return cleanTarget;
  }

  return hotLoadCommand(filePath);
}

function getMenuGuideText() {
  return (
    `⚡ 𝐒𝐈𝐘𝐀𝐌-𝐍𝐈𝐉𝐇𝐔𝐌 𝐀𝐈 𝐂𝐎𝐍𝐓𝐑𝐎𝐋 𝐏𝐀𝐍𝐄𝐋\n` +
    `ট্রিগার: siyamai / nijhumai\n\n` +
    `১. নতুন কমান্ড তৈরি ও লাইভ অ্যাড:\n` +
    `• siyamai <নাম> নামে একটি <কাজের বিবরণ> ফাইল অ্যাড করো\n\n` +
    `২. সব কমান্ড ফাইল একসাথে চেক:\n` +
    `• siyamai সব কমান্ড ফাইল চেক করে দেখো কোনো সমস্যা আছে কিনা\n\n` +
    `৩. নির্দিষ্ট ফাইল চেক ও সরাসরি লাইভ ফিক্স:\n` +
    `• siyamai call ফাইলটা চেক করো\n` +
    `• siyamai call ফাইলে সমস্যা থাকলে ঠিক করো\n\n` +
    `৪. কমান্ড ডিলিট ও লাইভ রিলোড:\n` +
    `• siyamai <নাম> ফাইলটা ডিলিট করো\n` +
    `• siyamai reload <নাম/all>\n\n` +
    `৫. ফাইল লিস্ট, মেমোরি ও API Key:\n` +
    `• siyamai সব ফাইলের লিস্ট দেখাও\n` +
    `• siyamai clear | siyamai setkey gsk_...`
  );
}

module.exports = {
  config: {
    name: "siyamai",
    aliases: ["nijhumai"],
    version: "100.0",
    author: "SIYAM-HASAN",
    countDown: 2,
    role: 0,
    shortDescription: {
      en: "SIYAM-NIJHUM Autonomous Bot Controller",
      bn: "SIYAM-NIJHUM স্বয়ংক্রিয় বট কন্ট্রোলার"
    },
    longDescription: {
      en: "Creates, audits, live-repairs, reloads, and deletes GoatBot commands automatically",
      bn: "স্বয়ংক্রিয়ভাবে কমান্ড তৈরি, সব ফাইল চেক, লাইভ ফিক্স, রিলোড ও ডিলিট করে"
    },
    category: "ai",
    guide: {
      en: "{pn} — open control menu and feature list",
      bn: "{pn} — সব কাজের লিস্ট ও গাইড দেখুন"
    }
  },

  onStart: async function ({ api, event, args, message, role }) {
    const { senderID, messageID, messageReply } = event;
    const uid = String(senderID);
    const store = loadStore();
    const sub = (args[0] || "").toLowerCase();

    if (!args.length && !messageReply) {
      return message.reply(wrapWithFrame(getMenuGuideText()));
    }

    if (sub === "clear" || sub === "reset") {
      userSessions.delete(uid);
      pendingFileFixes.delete(uid);
      return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
    }

    if (sub === "setkey") {
      if (api.unsendMessage) api.unsendMessage(messageID).catch(() => {});
      if (role < 2) {
        return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
      }
      const newKey = (args[1] || "").trim();
      if (!newKey || !newKey.startsWith("gsk_")) {
        return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
      }
      store.apiKey = newKey;
      saveStore(store);
      return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
    }

    if (sub === "reload") {
      if (role < 2) {
        return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
      }
      const targetArg = sanitizeFileName(args[1] || "all");
      try {
        if (!targetArg || targetArg === "all") {
          const files = (await fs.readdir(cmdsDir)).filter(
            (f) => f.endsWith(".js") && !f.startsWith("_temp")
          );
          for (const f of files) {
            try {
              hotLoadCommand(path.join(cmdsDir, f));
            } catch {}
          }
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        }
        const targetPath = path.join(cmdsDir, `${targetArg}.js`);
        if (!fs.existsSync(targetPath)) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        hotLoadCommand(targetPath);
        return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
      } catch {
        return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
      }
    }

    let userPrompt = args.join(" ").trim();

    if (messageReply && messageReply.body) {
      const repliedText = messageReply.body.trim();
      userPrompt = userPrompt
        ? `[Replied message: "${repliedText}"]\nRequest: ${userPrompt}`
        : `Respond concisely to this message:\n"${repliedText}"`;
    }

    const activeKey =
      store.apiKey && store.apiKey !== "YOUR_GROQ_API_KEY_HERE"
        ? store.apiKey
        : DEFAULT_GROQ_KEY;

    if (!activeKey || activeKey === "YOUR_GROQ_API_KEY_HERE") {
      return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
    }

    try {
      const pendingTarget = pendingFileFixes.get(uid);
      const fixApproveRegex = /^(হ্যাঁ|ঠিক করে দাও|ফিক্স করে দাও|ওইখানেই ঠিক করে দাও|fix it|fix|yes|do it|ঠিক করো|সমাধান করো)/i;

      if (pendingTarget && fixApproveRegex.test(userPrompt)) {
        if (role < 2) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        try {
          await fixAndHotReloadCommand(pendingTarget, userPrompt, activeKey);
          pendingFileFixes.delete(uid);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
      }

      const intent = await detectUserIntent(userPrompt, activeKey);

      if (intent.action === "create_cmd") {
        if (role < 2) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        try {
          const spec = intent.spec || userPrompt;
          await buildAndLoadCommand(spec, intent.name || "", activeKey);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
      }

      if (intent.action === "delete_cmd") {
        if (role < 2) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        const rawTarget = sanitizeFileName(intent.target || "");
        if (!rawTarget || PROTECTED_CMDS.includes(rawTarget)) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        const targetPath = path.join(cmdsDir, `${rawTarget}.js`);
        if (!fs.existsSync(targetPath)) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        try {
          hotUnloadCommand(rawTarget);
          await fs.remove(targetPath);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
      }

      if (intent.action === "check_all_files") {
        const brokenList = await scanAllCommandFiles();
        if (!brokenList.length) {
          return message.reply(wrapWithFrame("সব ফাইল ঠিক আছে, কোনো সমস্যা পাওয়া যায়নি।"));
        }
        return message.reply(
          wrapWithFrame(
            `⚠️ সমস্যাযুক্ত ফাইলসমূহ:\n${brokenList.map((f, i) => `${i + 1}. ${f}`).join("\n")}`
          )
        );
      }

      if (intent.action === "check_file") {
        const targetName = sanitizeFileName(intent.target || pendingTarget || "");
        const checkResult = await inspectSingleFileConcise(targetName, activeKey);

        if (!checkResult.found) {
          return message.reply(wrapWithFrame(checkResult.message));
        }

        if (checkResult.hasIssues) {
          pendingFileFixes.set(uid, sanitizeFileName(targetName));
          return message.reply(
            wrapWithFrame(
              `⚠️ ${checkResult.fileName} ফাইলে সমস্যা আছে:\n${checkResult.summary}\n\n"ঠিক করো" লিখলে লাইভ ঠিক করে দেব।`
            )
          );
        }

        pendingFileFixes.delete(uid);
        return message.reply(wrapWithFrame(`✅ ${checkResult.fileName}: কোনো সমস্যা নেই।`));
      }

      if (intent.action === "fix_file") {
        if (role < 2) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        const targetName = sanitizeFileName(intent.target || pendingTarget || "");
        if (!targetName) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        try {
          await fixAndHotReloadCommand(targetName, intent.instruction || userPrompt, activeKey);
          pendingFileFixes.delete(uid);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
      }

      if (intent.action === "reload_cmd") {
        if (role < 2) {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
        const rawTarget = sanitizeFileName(intent.target || "all");
        try {
          if (!rawTarget || rawTarget === "all") {
            const files = (await fs.readdir(cmdsDir)).filter(
              (f) => f.endsWith(".js") && !f.startsWith("_temp")
            );
            for (const f of files) {
              try {
                hotLoadCommand(path.join(cmdsDir, f));
              } catch {}
            }
            return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
          }
          const targetPath = path.join(cmdsDir, `${rawTarget}.js`);
          if (!fs.existsSync(targetPath)) {
            return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
          }
          hotLoadCommand(targetPath);
          return message.reply(wrapWithFrame("সাকসেসফুল ✅"));
        } catch {
          return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
        }
      }

      if (intent.action === "list_cmds") {
        const files = (await fs.readdir(cmdsDir))
          .filter((f) => f.endsWith(".js") && !f.startsWith("_temp"))
          .map((f) => f.replace(/\.js$/, ""))
          .sort();

        return message.reply(
          wrapWithFrame(`📂 কমান্ড লিস্ট (${files.length}টি):\n${files.join(", ")}`)
        );
      }

      const history = userSessions.get(uid) || [];

      const messagesPayload = [
        {
          role: "system",
          content: `${IDENTITY_CORE} Keep answers brief, clear, and well-structured.`
        },
        ...history.slice(-10),
        { role: "user", content: userPrompt }
      ];

      const res = await axios.post(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          model: "openai/gpt-oss-120b",
          messages: messagesPayload,
          temperature: 0.6,
          max_tokens: 1200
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
        return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
      }

      const updatedHistory = [
        ...history,
        { role: "user", content: userPrompt },
        { role: "assistant", content: replyContent }
      ].slice(-10);
      userSessions.set(uid, updatedHistory);

      const framedFullText = wrapWithFrame(replyContent);
      const chunks = splitMessage(framedFullText, 1900);
      for (const chunk of chunks) {
        await message.reply(chunk);
      }
    } catch (err) {
      const status = err.response?.status;
      if (status === 401) {
        return message.reply(wrapWithFrame("❌ API Key ভুল। `siyamai setkey gsk_...` দিয়ে ঠিক করুন।"));
      }
      if (status === 429) {
        return message.reply(wrapWithFrame("⏳ কিছুক্ষণ পর আবার চেষ্টা করুন।"));
      }
      return message.reply(wrapWithFrame("আনসাকসেসফুল ❌"));
    }
  }
};
