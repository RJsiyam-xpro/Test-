const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");

const DEFAULT_GROQ_KEY = process.env.GROQ_API_KEY || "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";

const configFile = path.join(__dirname, "cache", "siyamai_config.json");
const cmdsDir = __dirname;
const userSessions = new Map();
const pendingSingleFixes = new Map();
const pendingBatchFixes = new Map();

const BRAND_MODEL_NAME = "SIYAM-NIJHUM AI";
const HEADER_BLOCK = "👑 𝐒𝐈𝐘𝐀𝐌-𝐇𝐀𝐒𝐀𝐍 👑\n───────────────";
const FOOTER_BLOCK = "───────────────\n🧚‍♀️ 𝐍𝗜𝗝𝗛𝗨𝗠 𝗖𝗛𝗔𝗧𝗕𝗢𝗧";
const PROTECTED_CMDS = ["siyamai", "nijhumai", "sn", "help", "cmd"];

const IDENTITY_CORE =
  `You are ${BRAND_MODEL_NAME}, an advanced autonomous AI system for GoatBot. ` +
  `Respond naturally, concisely, and clearly in the user's language (Bangla, Banglish, or English). ` +
  `Use Unicode mathematical bold text (like 𝐒𝐔𝐂𝐂𝐄𝐒𝐒) for English emphasis instead of markdown asterisks.`;

function wrapWithFrame(bodyText) {
  const cleanBody = String(bodyText || "").trim();
  return `${HEADER_BLOCK}\n${cleanBody}\n${FOOTER_BLOCK}`;
}

function toBoldEnglish(text) {
  const upperOffset = 0x1d400 - 65;
  const lowerOffset = 0x1d41a - 97;
  const digitOffset = 0x1d7ce - 48;
  return String(text).replace(/[A-Za-z0-9]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) return String.fromCodePoint(code + upperOffset);
    if (code >= 97 && code <= 122) return String.fromCodePoint(code + lowerOffset);
    if (code >= 48 && code <= 57) return String.fromCodePoint(code + digitOffset);
    return ch;
  });
}

function isBotAdmin(senderID, role) {
  if (Number(role) >= 2) return true;
  const uid = String(senderID);
  const adminList =
    global.GoatBot?.config?.adminBot ||
    global.config?.ADMINBOT ||
    [];
  return Array.isArray(adminList) && adminList.map(String).includes(uid);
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
  let code = String(rawOutput || "").trim();
  const fenceMatch = code.match(/```(?:javascript|js)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    code = fenceMatch[1].trim();
  }
  return code;
}

function extractJsonObject(rawOutput) {
  const cleaned = String(rawOutput || "").trim();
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
    throw new Error("𝐆𝐨𝐚𝐭𝐁𝐨𝐭 মডিউল স্ট্রাকচার সঠিক নয় (config.name বা onStart নেই)।");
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

async function fetchRepliedCodeSource(messageReply) {
  if (!messageReply) return null;
  if (Array.isArray(messageReply.attachments) && messageReply.attachments.length > 0) {
    for (const att of messageReply.attachments) {
      const fname = String(att.filename || att.name || "");
      if (att.url && (fname.endsWith(".js") || fname.endsWith(".txt") || att.type === "file")) {
        try {
          const res = await axios.get(att.url, { responseType: "text", timeout: 15000 });
          if (typeof res.data === "string" && res.data.trim().length > 20) {
            return {
              code: extractCleanCode(res.data),
              suggestedName: sanitizeFileName(fname)
            };
          }
        } catch {}
      }
    }
  }

  const body = String(messageReply.body || "").trim();
  if (
    body.includes("module.exports") ||
    body.includes("onStart") ||
    body.includes("require(")
  ) {
    const clean = extractCleanCode(body);
    const nameMatch = clean.match(/name\s*:\s*["'`]([a-zA-Z0-9_-]+)["'`]/);
    return {
      code: clean,
      suggestedName: nameMatch ? sanitizeFileName(nameMatch[1]) : ""
    };
  }

  return null;
}

async function validateAndAutoRepairCode(rawCode, preferredName, activeKey) {
  let code = extractCleanCode(rawCode);
  let lastErrorReason = "";

  for (let attempt = 0; attempt < 2; attempt++) {
    const tempPath = path.join(cmdsDir, `_temp_val_${Date.now()}_${attempt}.js`);
    try {
      new Function(code);
      await fs.outputFile(tempPath, code, "utf8");
      delete require.cache[require.resolve(tempPath)];
      const mod = require(tempPath);
      await fs.remove(tempPath).catch(() => {});

      if (!mod || typeof mod !== "object") {
        throw new Error("module.exports অবজেক্ট পাওয়া যায়নি।");
      }
      if (!mod.config || !mod.config.name) {
        throw new Error("config বা config.name অনুপস্থিত।");
      }
      if (typeof mod.onStart !== "function") {
        throw new Error("onStart ফাংশন অনুপস্থিত।");
      }

      const finalName = sanitizeFileName(preferredName || mod.config.name);
      if (!finalName) {
        throw new Error("ফাইলের বৈধ নাম পাওয়া যায়নি।");
      }

      return { ok: true, code, cmdName: finalName };
    } catch (err) {
      await fs.remove(tempPath).catch(() => {});
      lastErrorReason = err.message;

      if (attempt === 0 && activeKey) {
        try {
          const repairPrompt =
            `You are ${BRAND_MODEL_NAME} Autonomous Node.js GoatBot Repair Engine.\n` +
            `Fix all syntax errors, missing braces, invalid imports, or GoatBot structure issues in this code.\n` +
            `Output ONLY raw JavaScript code without markdown fences or comments.`;
          const res = await axios.post(
            "https://api.groq.com/openai/v1/chat/completions",
            {
              model: "openai/gpt-oss-120b",
              messages: [
                { role: "system", content: repairPrompt },
                { role: "user", content: `Error: ${lastErrorReason}\n\nCode:\n${code}` }
              ],
              temperature: 0.1,
              max_tokens: 3500
            },
            {
              headers: {
                Authorization: `Bearer ${activeKey}`,
                "Content-Type": "application/json"
              },
              timeout: 25000
            }
          );
          const fixed = extractCleanCode(res.data?.choices?.[0]?.message?.content || "");
          if (fixed) code = fixed;
        } catch {}
      }
    }
  }

  return { ok: false, reason: lastErrorReason || "অজানা সিনট্যাক্স বা মডিউল ত্রুটি।" };
}

async function detectUserIntent(userPrompt, activeKey) {
  const routerPrompt =
    `You are the intent classifier for ${BRAND_MODEL_NAME} on a Node.js GoatBot server.\n` +
    `Analyze the user's message (Bangla, Banglish, or English) and return ONLY a valid JSON object matching ONE schema:\n` +
    `1. Get/view/show the raw source code of an existing command file (e.g., "call ফাইলটা দাও", "show code of help"):\n` +
    `   {"action":"get_code","target":"command_name_without_js"}\n` +
    `2. Add/save a command file from replied code/file:\n` +
    `   {"action":"add_from_reply","name":"optional_command_name"}\n` +
    `3. Create/build a brand new bot command from description:\n` +
    `   {"action":"create_cmd","name":"optional_command_name","spec":"detailed specification"}\n` +
    `4. Delete/remove an existing bot command:\n` +
    `   {"action":"delete_cmd","target":"command_name_without_js"}\n` +
    `5. Check ALL command files in folder for problems:\n` +
    `   {"action":"check_all_files"}\n` +
    `6. Check/inspect ONE specific command file:\n` +
    `   {"action":"check_file","target":"command_name_without_js"}\n` +
    `7. Fix/repair specific or multiple command files (e.g., "দুইটাই ঠিক করো", "fix call", "সবগুলো ঠিক করো"):\n` +
    `   {"action":"fix_files","targets":["optional_cmd1"],"fixAllBroken":false,"instruction":"fix details"}\n` +
    `8. Search/find command files or inspect command names/aliases/count:\n` +
    `   {"action":"search_cmds","query":"optional_keyword"}\n` +
    `9. Reload one or all command files into live memory:\n` +
    `   {"action":"reload_cmd","target":"command_name_or_all"}\n` +
    `10. Normal AI chat or general question:\n` +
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
    `1. Output ONLY raw JavaScript code. NEVER output markdown fences, comments, or explanations.\n` +
    `2. Export module.exports = { config: { name, aliases, version, author: "SIYAM-HASAN", countDown, role, shortDescription, longDescription, category, guide }, onStart: async function ({ api, event, args, message, usersData, threadsData }) {} }.\n` +
    `3. Wrap user-facing bot replies with header "👑 𝐒𝐈𝐘𝐀𝐌-𝐇𝐀𝐒𝐀𝐍 👑\\n───────────────\\n" and footer "\\n───────────────\\n🧚‍♀️ 𝐍𝗜𝗝𝗛𝗨𝗠 𝗖𝗛𝗔𝗧𝗕𝗢𝗧".\n` +
    `4. ${nameHint ? `Use config.name = "${nameHint}".` : "Choose a clean lowercase alphanumeric config.name."}\n` +
    `5. Handle all errors cleanly with try/catch.`;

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
  const validated = await validateAndAutoRepairCode(rawCode, nameHint, activeKey);

  if (!validated.ok) {
    throw new Error(`কোড জেনারেট হলেও সিনট্যাক্স বা মডিউল ত্রুটি রয়ে গেছে: ${validated.reason}`);
  }

  if (PROTECTED_CMDS.includes(validated.cmdName)) {
    throw new Error(`সুরক্ষিত সিস্টেম কমান্ড (${validated.cmdName}) ওভাররাইট করা যাবে না।`);
  }

  const finalPath = path.join(cmdsDir, `${validated.cmdName}.js`);
  await fs.outputFile(finalPath, validated.code, "utf8");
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
      brokenFiles.push({
        fileName: file,
        cmdName: file.replace(/\.js$/i, ""),
        reason: res.reason
      });
    }
  }
  return brokenFiles;
}

async function inspectSingleFileConcise(targetName, activeKey) {
  const cleanTarget = sanitizeFileName(targetName);
  if (!cleanTarget) {
    return { found: false, message: "কোন ফাইল চেক করতে হবে তার নাম উল্লেখ করুন।" };
  }

  const filePath = path.join(cmdsDir, `${cleanTarget}.js`);
  if (!fs.existsSync(filePath)) {
    return { found: false, message: `${cleanTarget}.js ফাইলটি ফোল্ডারে পাওয়া যায়নি।` };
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
    `Return ONLY valid JSON: {"hasIssues":true,"summary":"max 2 short sentences in clear Bangla explaining where, why, and what the bug is"}\n` +
    `If no real bug exists, return {"hasIssues":false,"summary":"কোনো সমস্যা পাওয়া যায়নি।"}.\n` +
    `Do NOT write markdown or code blocks.`;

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

async function fixAndHotReloadSingle(targetName, fixInstruction, activeKey) {
  const cleanTarget = sanitizeFileName(targetName);
  if (!cleanTarget) {
    return { ok: false, fileName: targetName, reason: "ফাইলের নাম সঠিক নয়।" };
  }

  const filePath = path.join(cmdsDir, `${cleanTarget}.js`);
  if (!fs.existsSync(filePath)) {
    return { ok: false, fileName: `${cleanTarget}.js`, reason: "ফোল্ডারে ফাইলটি পাওয়া যায়নি।" };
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

  try {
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
    const validated = await validateAndAutoRepairCode(repairedCode, cleanTarget, activeKey);

    if (!validated.ok) {
      return {
        ok: false,
        fileName: `${cleanTarget}.js`,
        reason: `কোড রিপেয়ার করার পরও ত্রুটি রয়ে গেছে: ${validated.reason}`
      };
    }

    await fs.outputFile(filePath, validated.code, "utf8");

    if (["siyamai", "nijhumai", "sn"].includes(cleanTarget)) {
      delete require.cache[require.resolve(filePath)];
      return { ok: true, fileName: `${cleanTarget}.js` };
    }

    hotLoadCommand(filePath);
    return { ok: true, fileName: `${cleanTarget}.js` };
  } catch (err) {
    return {
      ok: false,
      fileName: `${cleanTarget}.js`,
      reason: err.message || "সার্ভার বা সিনট্যাক্স ত্রুটির কারণে রিপেয়ার সম্পন্ন হয়নি।"
    };
  }
}

async function getCommandInventory(keyword = "") {
  const files = (await fs.readdir(cmdsDir))
    .filter((f) => f.endsWith(".js") && !f.startsWith("_temp"))
    .sort();

  const items = [];
  const q = String(keyword || "").trim().toLowerCase();

  for (const file of files) {
    const fullPath = path.join(cmdsDir, file);
    let cmdName = file.replace(/\.js$/i, "");
    let aliases = [];
    try {
      delete require.cache[require.resolve(fullPath)];
      const mod = require(fullPath);
      if (mod?.config?.name) cmdName = String(mod.config.name);
      if (Array.isArray(mod?.config?.aliases)) aliases = mod.config.aliases;
    } catch {}

    const allNames = [cmdName, ...aliases];
    if (!q || file.toLowerCase().includes(q) || allNames.some((n) => String(n).toLowerCase().includes(q))) {
      items.push({
        fileName: file,
        cmdName,
        aliases,
        nameCount: allNames.length
      });
    }
  }

  return { totalFiles: files.length, matched: items };
}

function getMenuGuideText() {
  return (
    `⚡ 𝐒𝐈𝐘𝐀𝐌-𝐍𝐈𝐉𝐇𝐔𝐌 𝐀𝐈 𝐂𝐎𝐍𝐓𝐑𝐎𝐋 𝐏𝐀𝐍𝐄𝐋\n` +
    `𝐓𝐑𝐈𝐆𝐆𝐄𝐑: siyamai / nijhumai / sn\n` +
    `𝐀𝐂𝐂𝐄𝐒𝐒: 𝐀𝐃𝐌𝐈𝐍 𝐎𝐍𝐋𝐘\n\n` +
    `১. নতুন কমান্ড তৈরি ও লাইভ অ্যাড:\n` +
    `• sn <নাম> নামে একটি <কাজের বিবরণ> ফাইল অ্যাড করো\n\n` +
    `২. চ্যাটে ফাইল বা কোড রিপ্লাই করে অ্যাড:\n` +
    `• কোড/ফাইলে রিপ্লাই করে লিখুন: sn এটা এড করো\n` +
    `• আগে থেকে থাকলে মেসেজে রিঅ্যাক্ট দিলে অটো রিপ্লেস হবে\n\n` +
    `৩. সব কমান্ড ফাইল চেক ও রিপ্লাইয়ে লাইভ ফিক্স:\n` +
    `• sn সব কমান্ড ফাইল চেক করে দেখো কোনো সমস্যা আছে কিনা\n` +
    `• ওই লিস্টে রিপ্লাই করে লিখুন: দুইটাই ঠিক করো / সব ঠিক করো\n\n` +
    `৪. সরাসরি ফাইল কোড দেখা (কোনো বাড়তি টেক্সট ছাড়া):\n` +
    `• sn <ফাইলের নাম> ফাইলটা দাও\n\n` +
    `৫. ফাইল খোঁজা, নাম গণনা, ডিলিট ও রিলোড:\n` +
    `• sn সব ফাইলের নাম ও সংখ্যা দেখাও / sn <নাম> খোঁজো\n` +
    `• sn <নাম> ডিলিট করো / sn reload <নাম/all>`
  );
}

module.exports = {
  config: {
    name: "siyamai",
    aliases: ["nijhumai", "sy"],
    version: "200.0",
    author: "SIYAM-HASAN",
    countDown: 2,
    role: 2,
    shortDescription: {
      en: "SIYAM-NIJHUM Autonomous Admin Controller",
      bn: "SIYAM-NIJHUM স্বয়ংক্রিয় অ্যাডমিন বট কন্ট্রোলার"
    },
    longDescription: {
      en: "Admin-only autonomous command builder, auditor, live-repairer, code viewer, and file manager",
      bn: "শুধুমাত্র অ্যাডমিনদের জন্য স্বয়ংক্রিয় কমান্ড তৈরি, অডিট, লাইভ রিপেয়ার, কোড এক্সপোর্ট ও ফাইল ম্যানেজার"
    },
    category: "admin",
    guide: {
      en: "{pn} — open admin control panel",
      bn: "{pn} — অ্যাডমিন কন্ট্রোল প্যানেল দেখুন"
    }
  },

  onStart: async function ({ api, event, args, message, role }) {
    const { senderID, messageID, messageReply } = event;
    const uid = String(senderID);

    if (!isBotAdmin(senderID, role)) {
      return message.reply(
        wrapWithFrame(`⛔ ${toBoldEnglish("ACCESS DENIED")}\nএই কমান্ডটি শুধুমাত্র বট অ্যাডমিন ব্যবহার করতে পারবেন।`)
      );
    }

    const store = loadStore();
    const sub = (args[0] || "").toLowerCase();

    if (!args.length && !messageReply) {
      return message.reply(wrapWithFrame(getMenuGuideText()));
    }

    if (sub === "clear" || sub === "reset") {
      userSessions.delete(uid);
      pendingSingleFixes.delete(uid);
      return message.reply(wrapWithFrame(`✅ ${toBoldEnglish("SUCCESS")}\nসেশন ও মেমোরি রিসেট করা হয়েছে।`));
    }

    if (sub === "setkey") {
      if (api.unsendMessage) api.unsendMessage(messageID).catch(() => {});
      const newKey = (args[1] || "").trim();
      if (!newKey || !newKey.startsWith("gsk_")) {
        return message.reply(
          wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\nসঠিক 𝐆𝐫𝐨𝐪 𝐀𝐏𝐈 𝐊𝐞𝐲 (gsk_...) প্রদান করুন।`)
        );
      }
      store.apiKey = newKey;
      saveStore(store);
      return message.reply(wrapWithFrame(`✅ ${toBoldEnglish("SUCCESS")}\nনতুন 𝐀𝐏𝐈 𝐊𝐞𝐲 সেভ করা হয়েছে।`));
    }

    if (sub === "reload") {
      const targetArg = sanitizeFileName(args[1] || "all");
      try {
        if (!targetArg || targetArg === "all") {
          const files = (await fs.readdir(cmdsDir)).filter(
            (f) => f.endsWith(".js") && !f.startsWith("_temp")
          );
          let loaded = 0;
          for (const f of files) {
            try {
              hotLoadCommand(path.join(cmdsDir, f));
              loaded++;
            } catch {}
          }
          return message.reply(
            wrapWithFrame(`✅ ${toBoldEnglish("SUCCESS")}\nমোট ${loaded}টি কমান্ড লাইভ রিলোড হয়েছে।`)
          );
        }
        const targetPath = path.join(cmdsDir, `${targetArg}.js`);
        if (!fs.existsSync(targetPath)) {
          return message.reply(
            wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${targetArg}.js ফাইলটি ফোল্ডারে পাওয়া যায়নি।`)
          );
        }
        hotLoadCommand(targetPath);
        return message.reply(
          wrapWithFrame(`✅ ${toBoldEnglish("SUCCESS")}\n${targetArg}.js লাইভ রিলোড সম্পন্ন হয়েছে।`)
        );
      } catch (err) {
        return message.reply(
          wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\nরিলোড ব্যর্থ হয়েছে: ${err.message}`)
        );
      }
    }

    let userPrompt = args.join(" ").trim();
    const activeKey =
      store.apiKey && store.apiKey !== "YOUR_GROQ_API_KEY_HERE"
        ? store.apiKey
        : DEFAULT_GROQ_KEY;

    if (!activeKey || activeKey === "YOUR_GROQ_API_KEY_HERE") {
      return message.reply(
        wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\nকোনো সক্রিয় 𝐀𝐏𝐈 𝐊𝐞𝐲 সেট করা নেই।`)
      );
    }

    try {
      if (messageReply && messageReply.messageID && pendingBatchFixes.has(messageReply.messageID)) {
        const batchList = pendingBatchFixes.get(messageReply.messageID) || [];
        const fixIntentCheck = /(ঠিক|ফিক্স|সমাধান|fix|repair)/i.test(userPrompt);
        if (fixIntentCheck && batchList.length > 0) {
          const targetsToFix = /(সব|সবগুলো|all)/i.test(userPrompt)
            ? batchList
            : batchList;

          const succeeded = [];
          const failed = [];

          for (const item of targetsToFix) {
            const res = await fixAndHotReloadSingle(item.cmdName, userPrompt, activeKey);
            if (res.ok) {
              succeeded.push(res.fileName);
            } else {
              failed.push({ fileName: res.fileName, reason: res.reason });
            }
          }

          pendingBatchFixes.delete(messageReply.messageID);

          if (failed.length === 0) {
            return message.reply(
              wrapWithFrame(
                `✅ ${toBoldEnglish("SUCCESS")}\nসবগুলো ফাইল (${succeeded.join(", ")}) সফলভাবে ঠিক করে লাইভ করা হয়েছে।`
              )
            );
          }

          const failDetails = failed
            .map((f, idx) => `${idx + 1}. ${f.fileName}: ${f.reason}`)
            .join("\n");

          const successPart = succeeded.length
            ? `সফলভাবে ঠিক হয়েছে: ${succeeded.join(", ")}\n\n`
            : "";

          return message.reply(
            wrapWithFrame(
              `❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${successPart}নিচের ফাইলগুলো ঠিক করা সম্ভব হয়নি কারণ:\n${failDetails}`
            )
          );
        }
      }

      const repliedSource = await fetchRepliedCodeSource(messageReply);
      const isAddCommandRequest =
        repliedSource &&
        /(এড|অ্যাড|যোগ|বসাও|সেভ|add|save|install)/i.test(userPrompt);

      if (isAddCommandRequest) {
        const nameOverrideMatch = userPrompt.match(/(?:নামে|name)\s*[:=-]?\s*([a-zA-Z0-9_-]+)/i);
        const preferredName = nameOverrideMatch
          ? sanitizeFileName(nameOverrideMatch[1])
          : repliedSource.suggestedName;

        const validation = await validateAndAutoRepairCode(
          repliedSource.code,
          preferredName,
          activeKey
        );

        if (!validation.ok) {
          return message.reply(
            wrapWithFrame(
              `❌ ${toBoldEnglish("UNSUCCESSFUL")}\nফাইলটিতে ত্রুটি পাওয়া গেছে এবং স্বয়ংক্রিয়ভাবে ঠিক করা সম্ভব হয়নি। এখানে ম্যানুয়ালি ঠিক করতে হবে:\n${validation.reason}`
            )
          );
        }

        const cmdName = validation.cmdName;
        if (PROTECTED_CMDS.includes(cmdName)) {
          return message.reply(
            wrapWithFrame(
              `❌ ${toBoldEnglish("UNSUCCESSFUL")}\nসুরক্ষিত সিস্টেম কমান্ড (${cmdName}) পরিবর্তন করা যাবে না।`
            )
          );
        }

        const targetPath = path.join(cmdsDir, `${cmdName}.js`);
        if (fs.existsSync(targetPath)) {
          const warnMsg = await message.reply(
            wrapWithFrame(
              `⚠️ ${toBoldEnglish("ALREADY EXISTS")}\n${cmdName}.js ফাইলটি আগে থেকেই রয়েছে। রিপ্লেস করতে এই মেসেজে যেকোনো রিঅ্যাক্ট দিন।`
            )
          );

          if (warnMsg?.messageID && global.GoatBot?.onReaction) {
            global.GoatBot.onReaction.set(warnMsg.messageID, {
              commandName: this.config.name,
              messageID: warnMsg.messageID,
              author: uid,
              type: "replace_cmd",
              cmdName,
              targetPath,
              code: validation.code
            });
          }
          return;
        }

        await fs.outputFile(targetPath, validation.code, "utf8");
        hotLoadCommand(targetPath);
        return message.reply(
          wrapWithFrame(
            `✅ ${toBoldEnglish("SUCCESS")}\n${cmdName}.js যাচাই করে সফলভাবে অ্যাড ও লাইভ করা হয়েছে।`
          )
        );
      }

      if (messageReply && messageReply.body && !repliedSource) {
        const repliedText = messageReply.body.trim();
        userPrompt = userPrompt
          ? `[Replied message: "${repliedText}"]\nRequest: ${userPrompt}`
          : `Respond concisely to this message:\n"${repliedText}"`;
      }

      const pendingTarget = pendingSingleFixes.get(uid);
      const fixApproveRegex = /^(হ্যাঁ|ঠিক করে দাও|ফিক্স করে দাও|ওইখানেই ঠিক করে দাও|fix it|fix|yes|do it|ঠিক করো|সমাধান করো)/i;

      if (pendingTarget && fixApproveRegex.test(userPrompt)) {
        const res = await fixAndHotReloadSingle(pendingTarget, userPrompt, activeKey);
        pendingSingleFixes.delete(uid);
        if (res.ok) {
          return message.reply(
            wrapWithFrame(
              `✅ ${toBoldEnglish("SUCCESS")}\n${res.fileName} সফলভাবে ঠিক করে লাইভ করা হয়েছে।`
            )
          );
        }
        return message.reply(
          wrapWithFrame(
            `❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${res.fileName} ঠিক করা সম্ভব হয়নি কারণ:\n${res.reason}`
          )
        );
      }

      const intent = await detectUserIntent(userPrompt, activeKey);

      if (intent.action === "get_code") {
        const targetName = sanitizeFileName(intent.target || "");
        if (!targetName) {
          return message.reply(
            wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\nকোন ফাইলের কোড দেখতে চান তার নাম লিখুন।`)
          );
        }
        const filePath = path.join(cmdsDir, `${targetName}.js`);
        if (!fs.existsSync(filePath)) {
          return message.reply(
            wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${targetName}.js ফাইলটি পাওয়া যায়নি।`)
          );
        }
        const rawCode = await fs.readFile(filePath, "utf8");
        const codeChunks = splitMessage(rawCode, 1950);
        for (const chunk of codeChunks) {
          await message.reply(chunk);
        }
        return;
      }

      if (intent.action === "create_cmd") {
        try {
          const spec = intent.spec || userPrompt;
          const createdName = await buildAndLoadCommand(spec, intent.name || "", activeKey);
          return message.reply(
            wrapWithFrame(
              `✅ ${toBoldEnglish("SUCCESS")}\n${createdName}.js তৈরি ও পরীক্ষা করে লাইভ করা হয়েছে।`
            )
          );
        } catch (err) {
          return message.reply(
            wrapWithFrame(
              `❌ ${toBoldEnglish("UNSUCCESSFUL")}\nনতুন কমান্ড তৈরি করা সম্ভব হয়নি কারণ:\n${err.message}`
            )
          );
        }
      }

      if (intent.action === "delete_cmd") {
        const rawTarget = sanitizeFileName(intent.target || "");
        if (!rawTarget || PROTECTED_CMDS.includes(rawTarget)) {
          return message.reply(
            wrapWithFrame(
              `❌ ${toBoldEnglish("UNSUCCESSFUL")}\nসুরক্ষিত বা অবৈধ কমান্ড ডিলিট করা সম্ভব নয়।`
            )
          );
        }
        const targetPath = path.join(cmdsDir, `${rawTarget}.js`);
        if (!fs.existsSync(targetPath)) {
          return message.reply(
            wrapWithFrame(
              `❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${rawTarget}.js ফাইলটি ফোল্ডারে পাওয়া যায়নি।`
            )
          );
        }
        try {
          hotUnloadCommand(rawTarget);
          await fs.remove(targetPath);
          return message.reply(
            wrapWithFrame(`✅ ${toBoldEnglish("SUCCESS")}\n${rawTarget}.js স্থায়ীভাবে ডিলিট করা হয়েছে।`)
          );
        } catch (err) {
          return message.reply(
            wrapWithFrame(
              `❌ ${toBoldEnglish("UNSUCCESSFUL")}\nফাইল ডিলিট করা যায়নি কারণ:\n${err.message}`
            )
          );
        }
      }

      if (intent.action === "check_all_files") {
        const brokenList = await scanAllCommandFiles();
        if (!brokenList.length) {
          return message.reply(
            wrapWithFrame(`✅ ${toBoldEnglish("ALL CLEAR")}\nসব কমান্ড ফাইল ঠিক আছে, কোনো সমস্যা পাওয়া যায়নি।`)
          );
        }
        const namesOnly = brokenList.map((b, i) => `${i + 1}. ${b.fileName}`).join("\n");
        const sentListMsg = await message.reply(wrapWithFrame(namesOnly));
        if (sentListMsg?.messageID) {
          pendingBatchFixes.set(sentListMsg.messageID, brokenList);
        }
        return;
      }

      if (intent.action === "check_file") {
        const targetName = sanitizeFileName(intent.target || pendingTarget || "");
        const checkResult = await inspectSingleFileConcise(targetName, activeKey);

        if (!checkResult.found) {
          return message.reply(
            wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${checkResult.message}`)
          );
        }

        if (checkResult.hasIssues) {
          pendingSingleFixes.set(uid, sanitizeFileName(targetName));
          return message.reply(
            wrapWithFrame(
              `⚠️ ${checkResult.fileName} ফাইলে সমস্যা পাওয়া গেছে:\n${checkResult.summary}\n\n"ঠিক করো" লিখলে লাইভ ঠিক করে দেওয়া হবে।`
            )
          );
        }

        pendingSingleFixes.delete(uid);
        return message.reply(
          wrapWithFrame(`✅ ${toBoldEnglish("ALL CLEAR")}\n${checkResult.fileName} ফাইলে কোনো সমস্যা নেই।`)
        );
      }

      if (intent.action === "fix_files") {
        let targets = Array.isArray(intent.targets)
          ? intent.targets.map(sanitizeFileName).filter(Boolean)
          : [];

        if (!targets.length && pendingTarget) {
          targets = [pendingTarget];
        }

        if (!targets.length || intent.fixAllBroken) {
          const broken = await scanAllCommandFiles();
          targets = broken.map((b) => b.cmdName);
        }

        if (!targets.length) {
          return message.reply(
            wrapWithFrame(`✅ ${toBoldEnglish("ALL CLEAR")}\nঠিক করার মতো কোনো ত্রুটিপূর্ণ ফাইল পাওয়া যায়নি।`)
          );
        }

        const succeeded = [];
        const failed = [];

        for (const t of targets) {
          const res = await fixAndHotReloadSingle(t, intent.instruction || userPrompt, activeKey);
          if (res.ok) succeeded.push(res.fileName);
          else failed.push({ fileName: res.fileName, reason: res.reason });
        }

        pendingSingleFixes.delete(uid);

        if (failed.length === 0) {
          return message.reply(
            wrapWithFrame(
              `✅ ${toBoldEnglish("SUCCESS")}\n${succeeded.join(", ")} সফলভাবে ঠিক করে লাইভ করা হয়েছে।`
            )
          );
        }

        const failReasonText = failed
          .map((f, idx) => `${idx + 1}. ${f.fileName}: ${f.reason}`)
          .join("\n");
        const okPrefix = succeeded.length ? `সফল হয়েছে: ${succeeded.join(", ")}\n\n` : "";

        return message.reply(
          wrapWithFrame(
            `❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${okPrefix}নিচের ফাইলগুলো ঠিক করা সম্ভব হয়নি কারণ:\n${failReasonText}`
          )
        );
      }

      if (intent.action === "search_cmds") {
        const inv = await getCommandInventory(intent.query || "");
        if (!inv.matched.length) {
          return message.reply(
            wrapWithFrame(`❌ ${toBoldEnglish("NOT FOUND")}\nএই নামে কোনো কমান্ড ফাইল পাওয়া যায়নি।`)
          );
        }
        const lines = inv.matched
          .slice(0, 40)
          .map(
            (item, i) =>
              `${i + 1}. ${item.fileName} (${item.nameCount}টি নাম: ${[item.cmdName, ...item.aliases].join(", ")})`
          )
          .join("\n");

        return message.reply(
          wrapWithFrame(
            `📂 ${toBoldEnglish("COMMAND INVENTORY")}\nমোট ফাইল: ${inv.totalFiles}টি | পাওয়া গেছে: ${inv.matched.length}টি\n\n${lines}`
          )
        );
      }

      if (intent.action === "reload_cmd") {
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
            return message.reply(
              wrapWithFrame(`✅ ${toBoldEnglish("SUCCESS")}\nসব কমান্ড ফাইল লাইভ রিলোড করা হয়েছে।`)
            );
          }
          const targetPath = path.join(cmdsDir, `${rawTarget}.js`);
          if (!fs.existsSync(targetPath)) {
            return message.reply(
              wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\n${rawTarget}.js ফাইলটি পাওয়া যায়নি।`)
            );
          }
          hotLoadCommand(targetPath);
          return message.reply(
            wrapWithFrame(`✅ ${toBoldEnglish("SUCCESS")}\n${rawTarget}.js লাইভ রিলোড করা হয়েছে।`)
          );
        } catch (err) {
          return message.reply(
            wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\nরিলোড ত্রুটি: ${err.message}`)
          );
        }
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
        return message.reply(
          wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\nসার্ভার থেকে কোনো উত্তর পাওয়া যায়নি।`)
        );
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
        return message.reply(
          wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\n𝐀𝐏𝐈 𝐊𝐞𝐲 ভুল রয়েছে। sn setkey gsk_... দিয়ে ঠিক করুন।`)
        );
      }
      if (status === 429) {
        return message.reply(
          wrapWithFrame(`⏳ ${toBoldEnglish("RATE LIMIT")}\nঅতিরিক্ত রিকোয়েস্টের কারণে কিছুক্ষণ পর আবার চেষ্টা করুন।`)
        );
      }
      return message.reply(
        wrapWithFrame(`❌ ${toBoldEnglish("UNSUCCESSFUL")}\nপ্রক্রিয়াটি সম্পন্ন হয়নি কারণ: ${err.message}`)
      );
    }
  },

  onReaction: async function ({ event, message, Reaction, role }) {
    const reactorID = String(event.userID || event.senderID || "");
    if (!Reaction || reactorID !== String(Reaction.author)) return;
    if (!isBotAdmin(reactorID, role)) return;

    if (Reaction.type === "replace_cmd") {
      try {
        global.GoatBot?.onReaction?.delete(Reaction.messageID);
        await fs.outputFile(Reaction.targetPath, Reaction.code, "utf8");
        hotLoadCommand(Reaction.targetPath);
        return message.reply(
          wrapWithFrame(
            `✅ ${toBoldEnglish("SUCCESS")}\n${Reaction.cmdName}.js ফাইলটি সফলভাবে রিপ্লেস ও লাইভ করা হয়েছে।`
          )
        );
      } catch (err) {
        return message.reply(
          wrapWithFrame(
            `❌ ${toBoldEnglish("UNSUCCESSFUL")}\nরিপ্লেস করা সম্ভব হয়নি কারণ: ${err.message}`
          )
        );
      }
    }
  }
};
