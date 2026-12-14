const fs = require('fs-extra');
const path = require('path');
const axios = require('axios');

const GROQ_API_KEY = process.env.GROQ_API_KEY || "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";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "AQ.Ab8RN6ImXd9VmEOnkXRRWwTm8l4oEaYHKBsNrC4XtD_31qc5ng";

const COMMANDS_DIR = __dirname;
const BACKUP_DIR = path.join(COMMANDS_DIR, 'backups');
const HEADER = "👑 𝐒𝐈𝐘𝐀𝐌-𝐇𝐀𝐒𝐀𝐍 👑";
const FOOTER = "🧚‍♀️ 𝐍𝗜𝗝𝗛𝗨𝗠 𝗖𝗛𝗔𝗧𝗕𝗢𝗧";

const memoryStore = new Map();
const commandUsage = new Map();
const spamTracker = new Map();
const unloadedCommands = new Map();
const processedEvents = new Map();
let autoCheckInterval = null;
let cachedGroqModels = null;
let cachedGroqModelsAt = 0;

function box(text) {
  return `${HEADER}\n\n${text}\n\n${FOOTER}`;
}

function isDuplicateEvent(event) {
  const mid = event?.messageID;
  if (!mid) return false;
  const now = Date.now();
  for (const [k, ts] of processedEvents.entries()) {
    if (now - ts > 15000) processedEvents.delete(k);
  }
  if (processedEvents.has(mid)) return true;
  processedEvents.set(mid, now);
  return false;
}

function getCommandRegistry() {
  if (global.GoatBot && global.GoatBot.commands) {
    return global.GoatBot.commands;
  }
  if (global.client && global.client.commands) {
    return global.client.commands;
  }
  return new Map();
}

const configObject = {
  name: "siyamai",
  aliases: ["nijhumai", "siyai", "smai"],
  version: "3.5.0",
  author: "Siam",
  credits: "Siam",
  role: 0,
  hasPermssion: 0,
  countDown: 2,
  cooldowns: 2,
  category: "system",
  commandCategory: "system",
  description: {
    en: "Autonomous AI brain and full bot control system",
    bn: "স্বয়ংক্রিয় এআই ব্রেইন এবং ফুল বট কন্ট্রোল সিস্টেম"
  },
  usages: "[বার্তা বা কমান্ড]",
  guide: {
    en: "{pn} [message or command]",
    bn: "{pn} [বার্তা বা কমান্ড]"
  }
};

function getAuthorAndStyle() {
  let authorName = "Siam";
  let styleSample = "";
  try {
    const files = fs.readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.js') && f !== path.basename(__filename));
    for (const file of files) {
      const content = fs.readFileSync(path.join(COMMANDS_DIR, file), 'utf8');
      const creditMatch = content.match(/(?:credits|author)\s*:\s*["'`]([^"'`]+)["'`]/);
      if (creditMatch && creditMatch[1]) {
        authorName = creditMatch[1];
      }
      if (!styleSample && (content.includes('module.exports.config') || content.includes('config:'))) {
        styleSample = content.slice(0, 1400);
      }
      if (authorName !== "Siam" && styleSample) break;
    }
  } catch (e) {}
  return { authorName, styleSample };
}

async function resolveGroqModels() {
  const now = Date.now();
  if (cachedGroqModels && now - cachedGroqModelsAt < 15 * 60 * 1000) {
    return cachedGroqModels;
  }

  const fallbackList = [
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
    "qwen/qwen3-32b",
    "openai/gpt-oss-20b"
  ];

  if (!GROQ_API_KEY) return fallbackList;

  try {
    const res = await axios.get("https://api.groq.com/openai/v1/models", {
      headers: { "Authorization": `Bearer ${GROQ_API_KEY}` },
      timeout: 8000
    });
    const data = Array.isArray(res.data?.data) ? res.data.data : [];
    const ids = data
      .map(m => m && m.id)
      .filter(id => typeof id === "string" && !/whisper|guard|tts|embed|prompt-guard/i.test(id));

    const merged = Array.from(new Set([...ids, ...fallbackList]));
    cachedGroqModels = merged;
    cachedGroqModelsAt = now;
    return merged;
  } catch (e) {
    return fallbackList;
  }
}

async function callAI(messages, isJson = false) {
  const errors = [];

  if (GROQ_API_KEY) {
    const groqModels = await resolveGroqModels();
    for (const model of groqModels) {
      try {
        const payload = {
          model,
          messages: messages,
          temperature: 0.75,
          max_tokens: 4096
        };
        if (isJson) payload.response_format = { type: "json_object" };
        const res = await axios.post("https://api.groq.com/openai/v1/chat/completions", payload, {
          headers: {
            "Authorization": `Bearer ${GROQ_API_KEY}`,
            "Content-Type": "application/json"
          },
          timeout: 30000
        });
        const content = res.data?.choices?.[0]?.message?.content;
        if (content) return content;
      } catch (err) {
        const status = err.response?.status || err.message;
        errors.push(`Groq(${model}): ${status}`);
        if (status === 401 || status === 403) break;
      }
    }
  }

  if (GEMINI_API_KEY && GEMINI_API_KEY.startsWith("AIza")) {
    const geminiModels = ["gemini-2.5-flash", "gemini-2.0-flash"];
    for (const gModel of geminiModels) {
      try {
        const systemMsg = messages.find(m => m.role === 'system')?.content || "";
        const userMsgs = messages.filter(m => m.role !== 'system').map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n');
        const fullPrompt = `${systemMsg}\n\n${userMsgs}`;
        const res = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${gModel}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
          {
            contents: [{ parts: [{ text: fullPrompt }] }],
            generationConfig: isJson ? { responseMimeType: "application/json" } : {}
          },
          { timeout: 30000 }
        );
        const gText = res.data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (gText) return gText;
      } catch (err) {
        errors.push(`Gemini(${gModel}): ${err.response?.status || err.message}`);
      }
    }
  } else if (GEMINI_API_KEY) {
    errors.push("Gemini: Invalid key format (AIza... required)");
  }

  throw new Error(errors.length ? errors.slice(0, 4).join(" | ") : "API_KEY_MISSING");
}

function isBotAdmin(senderID, role = 0) {
  if (Number(role) >= 2) return true;
  const uid = String(senderID);
  const miraiAdmins = global.config?.ADMINBOT || [];
  const goatAdmins = global.GoatBot?.config?.adminBot || [];
  return miraiAdmins.map(String).includes(uid) || goatAdmins.map(String).includes(uid);
}

function verifyCodeSyntaxAndModule(code, tempHint = "verify") {
  new Function(code);
  const tempFile = path.join(COMMANDS_DIR, `_tmp_${tempHint}_${Date.now()}.js`);
  try {
    fs.writeFileSync(tempFile, code, 'utf8');
    delete require.cache[require.resolve(tempFile)];
    const mod = require(tempFile);
    delete require.cache[require.resolve(tempFile)];
    fs.removeSync(tempFile);
    const hasEntry = typeof mod?.onStart === 'function' || typeof mod?.run === 'function' || typeof mod?.onChat === 'function' || typeof mod?.handleEvent === 'function';
    if (!mod || !mod.config || !mod.config.name || !hasEntry) {
      return { valid: false, error: "config.name অথবা onStart/run ফাংশন অনুপস্থিত।" };
    }
    return { valid: true, mod };
  } catch (err) {
    try {
      delete require.cache[require.resolve(tempFile)];
      fs.removeSync(tempFile);
    } catch (e) {}
    return { valid: false, error: err.message };
  }
}

function reloadCommandFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    delete require.cache[require.resolve(filePath)];
    const cmd = require(filePath);
    if (cmd && cmd.config && cmd.config.name) {
      const cmdName = cmd.config.name.toLowerCase();
      if (global.GoatBot && global.GoatBot.commands) {
        global.GoatBot.commands.set(cmdName, cmd);
      }
      if (global.client && global.client.commands) {
        global.client.commands.set(cmd.config.name, cmd);
      }
      return true;
    }
  } catch (e) {
    return false;
  }
  return false;
}

async function backupFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    await fs.ensureDir(BACKUP_DIR);
    const base = path.basename(filePath);
    const dest = path.join(BACKUP_DIR, `${base}.${Date.now()}.bak`);
    await fs.copy(filePath, dest);
  } catch (e) {}
}

async function validateAndRepairCode(rawCode, fileNameHint = "cmd.js") {
  const { authorName, styleSample } = getAuthorAndStyle();
  const cleanRaw = String(rawCode || "").replace(/^```(?:javascript|js)?\n?/i, '').replace(/```$/i, '').trim();
  const sysPrompt = `You are an expert Node.js GoatBot/Mirai command developer.
Analyze the provided JavaScript command code (which may be from WhatsApp Baileys/whatsapp-web.js, Telegram Telegraf/bot-api, or incomplete/broken JS).
1. Convert any WhatsApp or Telegram specific API calls/handlers into real, working Facebook Messenger GoatBot/Mirai format (module.exports = { config: { name, version: "1.0", author: "${authorName}", credits: "${authorName}", role: 0, countDown: 2, category: "general" }, onStart: async function({ api, event, args, message }) {}, run: async function({ api, event, args }) {} }).
2. Use Messenger/GoatBot methods (message.reply(...) or api.sendMessage(..., event.threadID, event.messageID)) instead of ctx.reply, bot.sendMessage, or sock.sendMessage.
3. Fix all syntax errors, missing braces, or incomplete sections so the code is 100% genuine and runnable.
4. Match the style of existing bot commands:
${styleSample}
5. Return ONLY raw valid JavaScript code without markdown fences or comments.`;

  const fixed = await callAI([
    { role: "system", content: sysPrompt },
    { role: "user", content: `Filename: ${fileNameHint}\nCode:\n${cleanRaw}` }
  ]);
  return fixed.replace(/^```(?:javascript|js)?\n?/i, '').replace(/```$/i, '').trim();
}

async function scanAllCommands(autoFix = false) {
  const files = fs.readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.js') && !f.startsWith('_tmp_') && f !== path.basename(__filename));
  const broken = [];
  const fixedList = [];
  const failedFixList = [];

  for (const file of files) {
    const fullPath = path.join(COMMANDS_DIR, file);
    try {
      const code = fs.readFileSync(fullPath, 'utf8');
      const check = verifyCodeSyntaxAndModule(code, file.replace(/\.js$/i, ''));
      if (!check.valid) {
        throw new Error(check.error);
      }
    } catch (err) {
      broken.push({ file, fullPath, error: err.message });
      if (autoFix) {
        try {
          await backupFile(fullPath);
          const oldCode = fs.readFileSync(fullPath, 'utf8');
          const repaired = await validateAndRepairCode(oldCode, file);
          const recheck = verifyCodeSyntaxAndModule(repaired, file.replace(/\.js$/i, ''));
          if (!recheck.valid) {
            failedFixList.push(`${file} (${recheck.error})`);
            continue;
          }
          fs.writeFileSync(fullPath, repaired, 'utf8');
          if (reloadCommandFile(fullPath)) {
            fixedList.push(file);
          } else {
            failedFixList.push(`${file} (লোড করা যায়নি)`);
          }
        } catch (fixErr) {
          failedFixList.push(`${file} (${fixErr.message})`);
        }
      }
    }
  }
  return { total: files.length, broken, fixedList, failedFixList };
}

async function uploadPastebinLink(content) {
  try {
    const res = await axios.post("https://paste.rs/", content, {
      headers: { "Content-Type": "text/plain" },
      timeout: 15000
    });
    return String(res.data).trim();
  } catch (e) {
    return null;
  }
}

async function fetchLiveWeather(query) {
  try {
    const res = await axios.get(`https://wttr.in/${encodeURIComponent(query)}?format=3`, { timeout: 8000 });
    if (res.data && !String(res.data).includes('Unknown location')) {
      return String(res.data).trim();
    }
  } catch (e) {}
  return null;
}

function startAutoCheck() {
  if (autoCheckInterval) clearInterval(autoCheckInterval);
  autoCheckInterval = setInterval(async () => {
    try {
      await scanAllCommands(true);
    } catch (e) {}
  }, 10 * 60 * 1000);
}

async function replyText(api, event, message, text) {
  if (message && typeof message.reply === 'function') {
    return message.reply(text);
  }
  return api.sendMessage(text, event.threadID, event.messageID);
}

function resolveTargetCmdName(rawName, fallbackPrefix = "cmd") {
  const cleaned = String(rawName || "")
    .replace(/\.js$/i, "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .toLowerCase();
  if (cleaned.length >= 2) return cleaned.slice(0, 15);
  return fallbackPrefix + Math.floor(10 + Math.random() * 89);
}

async function handleIncomingEvent({ api, event, message, role }) {
  if (isDuplicateEvent(event)) return;
  const { senderID, body, messageReply } = event;
  if (!body || senderID === api.getCurrentUserID()) return;

  const now = Date.now();
  const userSpam = spamTracker.get(senderID) || [];
  const recent = userSpam.filter(t => now - t < 10000);
  recent.push(now);
  spamTracker.set(senderID, recent);
  if (recent.length > 6 && !isBotAdmin(senderID, role)) {
    return replyText(api, event, message, box("এই! এত স্প্যাম করিস ক্যান? একটু থাম, নাইলে ব্লক খাবি কিন্তু! 😒"));
  }

  const prefix = global.GoatBot?.config?.prefix || global.config?.PREFIX || "/";
  if (body.startsWith(prefix)) {
    const cmdName = body.slice(prefix.length).trim().split(/\s+/)[0].toLowerCase();
    commandUsage.set(cmdName, (commandUsage.get(cmdName) || 0) + 1);
  }

  const triggers = ["siyamai", "nijhumai", "siyai", "smai"];
  const lowerBody = body.trim().toLowerCase();
  const isTriggered = triggers.some(t => lowerBody === t || lowerBody.startsWith(t + " "));
  const isReplyToBot = messageReply && messageReply.senderID === api.getCurrentUserID();

  if (!isTriggered && !isReplyToBot) return;

  let promptText = body.trim();
  if (isTriggered) {
    for (const t of triggers) {
      if (lowerBody === t) {
        promptText = "হ্যালো";
        break;
      } else if (lowerBody.startsWith(t + " ")) {
        promptText = body.trim().slice(t.length).trim();
        break;
      }
    }
  }

  return processRequest({ api, event, message, role, promptText });
}

async function processRequest({ api, event, message, role, promptText }) {
  const { senderID, messageReply } = event;
  const admin = isBotAdmin(senderID, role);
  const registry = getCommandRegistry();

  if (!GROQ_API_KEY && !GEMINI_API_KEY) {
    return replyText(api, event, message, box("⚠️ GROQ_API_KEY বা GEMINI_API_KEY সেট করা নেই! আগে সঠিক API Key সেট করো।"));
  }

  try {
    const intentPrompt = `Analyze the user's message and classify the intent into JSON.
User is Admin: ${admin}
Has Replied Message: ${Boolean(messageReply && messageReply.body)}
Message: "${promptText}"

Possible intents:
1. "CHECK_COMMANDS": User wants to scan/check command files for errors.
2. "FIX_COMMANDS": User wants to fix broken command files automatically.
3. "SEARCH_COMMANDS": User wants to search/count commands starting with a letter or keyword (extract "query").
4. "CREATE_COMMAND": User wants to create and add a new command file (e.g. video file, caption file, media file, jokes) (extract "description" and 2-3 character "shortName").
5. "INSTALL_REPLIED": User replied to code/file content and wants it added/installed to the bot.
6. "REPAIR_REPLIED_LINK": User replied to code/file content and wants it fixed and returned as a link (or directly added if requested, extract "shouldAdd": boolean).
7. "DELETE_TEMP": User wants to temporarily delete/remove a command until restart (extract "target").
8. "UNLOAD_ALL": User wants to unload all other commands except this AI file.
9. "RELOAD_ALL": User wants to reload all unloaded commands back.
10. "REMOVE_ADMIN": User wants to remove someone or self from bot admin (extract "targetUid" or "self").
11. "SUPPORT_MEDIA": User asks for a video or YouTube song using existing bot commands (extract "mediaType": "video"|"music", "query").
12. "STATS": User wants command usage statistics or total command count.
13. "GET_FILE_CODE": User asks to see/get the raw source code of a specific command file (extract "target").
14. "CHAT": Normal human conversation, weather, news, jokes, flirting, anger, etc.

Return JSON: {"intent": "...", "query": "...", "description": "...", "shortName": "...", "shouldAdd": false, "target": "...", "mediaType": "...", "targetUid": "..."}`;

    const intentRaw = await callAI([{ role: "system", content: intentPrompt }], true);
    let parsed = { intent: "CHAT" };
    try {
      parsed = JSON.parse(intentRaw);
    } catch (e) {}

    const adminOnlyIntents = [
      "CHECK_COMMANDS", "FIX_COMMANDS", "CREATE_COMMAND",
      "INSTALL_REPLIED", "REPAIR_REPLIED_LINK", "DELETE_TEMP",
      "UNLOAD_ALL", "RELOAD_ALL", "REMOVE_ADMIN", "GET_FILE_CODE"
    ];

    if (adminOnlyIntents.includes(parsed.intent) && !admin) {
      return replyText(api, event, message, box("এই কাজগুলা শুধু আমার বসের (বট অ্যাডমিন) জন্য! তোর পারমিশন নাই, সাধারণ কথা বল। 😏"));
    }

    switch (parsed.intent) {
      case "GET_FILE_CODE": {
        const cleanName = String(parsed.target || "").replace(/\.js$/i, "").replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
        if (!cleanName) {
          return replyText(api, event, message, box("❌ কোন কমান্ড ফাইলের কোড চাচ্ছো তার নাম বলো!"));
        }
        const filePath = path.join(COMMANDS_DIR, `${cleanName}.js`);
        if (!fs.existsSync(filePath)) {
          return replyText(api, event, message, box(`❌ "${cleanName}.js" ফাইলটি খুঁজে পাওয়া যায়নি!`));
        }
        const rawContent = fs.readFileSync(filePath, 'utf8');
        if (rawContent.length <= 3800) {
          return replyText(api, event, message, rawContent);
        }
        const link = await uploadPastebinLink(rawContent);
        return replyText(api, event, message, link ? link : rawContent.slice(0, 3800));
      }

      case "CHECK_COMMANDS": {
        const res = await scanAllCommands(false);
        if (res.broken.length === 0) {
          return replyText(api, event, message, box(`✅ সব ঠিক আছে! মোট ${res.total}টি কমান্ড চেক করা হয়েছে, কোনো সমস্যা পাওয়া যায়নি।`));
        }
        const list = res.broken.map((b, i) => `${i + 1}. ${b.file} (${b.error})`).join('\n');
        return replyText(api, event, message, box(`⚠️ মোট ${res.total}টি ফাইলের মধ্যে ${res.broken.length}টিতে সমস্যা পাওয়া গেছে:\n\n${list}\n\nঠিক করতে বললে এখনই ঠিক করে দিচ্ছি!`));
      }

      case "FIX_COMMANDS": {
        const res = await scanAllCommands(true);
        if (res.broken.length === 0) {
          return replyText(api, event, message, box("✅ কোনো ফাইলেই সমস্যা নেই, সব আগে থেকেই ঠিক আছে!"));
        }
        let msg = "";
        if (res.fixedList.length > 0) {
          msg += `🛠️ সফলভাবে ${res.fixedList.length}টি ফাইল মেরামত করে রিস্টার্ট ছাড়াই লোড করা হয়েছে:\n- ${res.fixedList.join('\n- ')}`;
        }
        if (res.failedFixList.length > 0) {
          msg += `${msg ? '\n\n' : ''}❌ নিচের ফাইলগুলো ঠিক করা সম্ভব হয়নি:\n- ${res.failedFixList.join('\n- ')}`;
        }
        return replyText(api, event, message, box(msg));
      }

      case "SEARCH_COMMANDS": {
        const q = (parsed.query || "").toLowerCase();
        const allCmds = Array.from(registry.keys());
        const matched = q ? allCmds.filter(c => String(c).toLowerCase().startsWith(q) || String(c).toLowerCase().includes(q)) : allCmds;
        return replyText(api, event, message, box(`📂 "${q || 'সব'}" দিয়ে মোট ${matched.length}টি কমান্ড পাওয়া গেছে:\n${matched.join(', ') || 'কিছুই পাওয়া যায়নি'}`));
      }

      case "CREATE_COMMAND": {
        const { authorName, styleSample } = getAuthorAndStyle();
        const shortName = resolveTargetCmdName(parsed.shortName || "cmd", "cm");

        const genPrompt = `Write a complete, working Node.js command file for a Facebook Messenger GoatBot/Mirai bot.
Task: ${parsed.description || promptText}
Requirements:
- config.name MUST be "${shortName}"
- config.author and config.credits MUST be "${authorName}"
- Include config.name, onStart: async function({ api, event, args, message }) {} AND module.exports.run = async function({ api, event, args }) {}
- Follow this exact coding style and design structure:
${styleSample}
- Handle errors gracefully without crashing.
- Do not include comments in the code. Return ONLY raw JavaScript code, no markdown backticks.`;

        let code = await callAI([{ role: "system", content: genPrompt }]);
        code = code.replace(/^```(?:javascript|js)?\n?/i, '').replace(/```$/i, '').trim();
        let check = verifyCodeSyntaxAndModule(code, shortName);
        if (!check.valid) {
          code = await validateAndRepairCode(code, `${shortName}.js`);
          check = verifyCodeSyntaxAndModule(code, shortName);
        }
        if (!check.valid) {
          return replyText(api, event, message, box(`❌ কমান্ড "${shortName}.js" তৈরি করা সম্ভব হয়নি। কারণ: ${check.error}`));
        }

        const finalName = resolveTargetCmdName(check.mod.config.name || shortName, "cm");
        const filePath = path.join(COMMANDS_DIR, `${finalName}.js`);
        if (fs.existsSync(filePath)) await backupFile(filePath);
        fs.writeFileSync(filePath, code, 'utf8');
        const loaded = reloadCommandFile(filePath);
        if (!loaded) {
          return replyText(api, event, message, box(`❌ ফাইল "${finalName}.js" সেভ হয়েছে কিন্তু বটে লোড করা যায়নি।`));
        }
        return replyText(api, event, message, box(`✅ নতুন কমান্ড ফাইল "${finalName}.js" তৈরি ও যাচাই করে বটে অ্যাড করা হয়েছে!`));
      }

      case "INSTALL_REPLIED": {
        if (!messageReply || !messageReply.body) {
          return replyText(api, event, message, box("❌ যে কোড বা ফাইলটি অ্যাড করতে চাও সেটিতে রিপ্লাই দিয়ে বলো!"));
        }
        const fixedCode = await validateAndRepairCode(messageReply.body, "cmd.js");
        const check = verifyCodeSyntaxAndModule(fixedCode, "install");
        if (!check.valid) {
          return replyText(api, event, message, box(`❌ কোডটি মেসেঞ্জার/বট উপযোগী করা যায়নি। কারণ: ${check.error}`));
        }
        const cmdName = resolveTargetCmdName(check.mod.config.name, "in");
        const filePath = path.join(COMMANDS_DIR, `${cmdName}.js`);
        if (fs.existsSync(filePath)) await backupFile(filePath);
        fs.writeFileSync(filePath, fixedCode, 'utf8');
        const loaded = reloadCommandFile(filePath);
        if (!loaded) {
          return replyText(api, event, message, box(`❌ "${cmdName}.js" ফাইলটি তৈরি হয়েছে কিন্তু লোড করা যায়নি।`));
        }
        return replyText(api, event, message, box(`✅ ফাইলটি যাচাই ও মেসেঞ্জার উপযোগী করে "${cmdName}.js" নামে সফলভাবে ইনস্টল ও লোড করা হয়েছে!`));
      }

      case "REPAIR_REPLIED_LINK": {
        if (!messageReply || !messageReply.body) {
          return replyText(api, event, message, box("❌ যে ফাইলের কোড ঠিক করতে চাও সেটিতে রিপ্লাই দাও!"));
        }
        const fixedCode = await validateAndRepairCode(messageReply.body, "fix.js");
        const check = verifyCodeSyntaxAndModule(fixedCode, "repair");
        if (!check.valid) {
          return replyText(api, event, message, box(`❌ কোডটি সম্পূর্ণ ঠিক করা সম্ভব হয়নি। কারণ: ${check.error}`));
        }
        if (parsed.shouldAdd) {
          const cmdName = resolveTargetCmdName(check.mod.config.name, "fx");
          const filePath = path.join(COMMANDS_DIR, `${cmdName}.js`);
          if (fs.existsSync(filePath)) await backupFile(filePath);
          fs.writeFileSync(filePath, fixedCode, 'utf8');
          const loaded = reloadCommandFile(filePath);
          if (!loaded) {
            return replyText(api, event, message, box(`❌ "${cmdName}.js" সেভ হয়েছে কিন্তু লোড করা যায়নি।`));
          }
          return replyText(api, event, message, box(`✅ কোডটি ঠিক করে "${cmdName}.js" নামে বটে অ্যাড করা হয়েছে!`));
        }
        const link = await uploadPastebinLink(fixedCode);
        if (link) {
          return replyText(api, event, message, box(`✅ তোমার ফাইলটি সম্পূর্ণ ঠিক করা হয়েছে! লিংক থেকে দেখে নাও:\n${link}`));
        } else {
          return replyText(api, event, message, box(`✅ ফাইল ঠিক করা হয়েছে:\n\n${fixedCode.slice(0, 3200)}`));
        }
      }

      case "DELETE_TEMP": {
        const target = (parsed.target || "").toLowerCase().trim();
        let foundKey = null;
        for (const key of registry.keys()) {
          if (String(key).toLowerCase() === target) {
            foundKey = key;
            break;
          }
        }
        if (!foundKey) {
          return replyText(api, event, message, box(`❌ "${target}" নামে কোনো কমান্ড চালু নেই।`));
        }
        unloadedCommands.set(foundKey, registry.get(foundKey));
        registry.delete(foundKey);
        return replyText(api, event, message, box(`🗑️ "${foundKey}" কমান্ডটি সাময়িকভাবে ডিলিট করা হয়েছে। রিস্টার্ট দিলে বা লোড করতে বললে আবার চলে আসবে!`));
      }

      case "UNLOAD_ALL": {
        const selfName = configObject.name;
        let count = 0;
        for (const [key, val] of registry.entries()) {
          if (String(key).toLowerCase() !== selfName) {
            unloadedCommands.set(key, val);
            registry.delete(key);
            count++;
          }
        }
        return replyText(api, event, message, box(`🔒 সব কমান্ড (${count}টি) আনলোড করা হয়েছে! এখন শুধু আমি একাই সচল আছি।`));
      }

      case "RELOAD_ALL": {
        for (const [key, val] of unloadedCommands.entries()) {
          registry.set(key, val);
        }
        unloadedCommands.clear();
        const files = fs.readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.js') && !f.startsWith('_tmp_'));
        for (const f of files) {
          reloadCommandFile(path.join(COMMANDS_DIR, f));
        }
        return replyText(api, event, message, box("🔓 সব কমান্ড আবার লোড করা হয়েছে! এখন সব আগের মতো কাজ করবে।"));
      }

      case "REMOVE_ADMIN": {
        const targetUid = parsed.targetUid === "self" || !parsed.targetUid ? String(senderID) : String(parsed.targetUid).replace(/[^0-9]/g, '');
        let removed = false;
        if (Array.isArray(global.config?.ADMINBOT)) {
          const idx = global.config.ADMINBOT.map(String).indexOf(targetUid);
          if (idx !== -1) {
            global.config.ADMINBOT.splice(idx, 1);
            removed = true;
          }
        }
        if (Array.isArray(global.GoatBot?.config?.adminBot)) {
          const gIdx = global.GoatBot.config.adminBot.map(String).indexOf(targetUid);
          if (gIdx !== -1) {
            global.GoatBot.config.adminBot.splice(gIdx, 1);
            removed = true;
          }
        }
        if (removed) {
          if (global.configPath && fs.existsSync(global.configPath)) {
            const cfg = require(global.configPath);
            cfg.ADMINBOT = global.config.ADMINBOT;
            fs.writeFileSync(global.configPath, JSON.stringify(cfg, null, 2), 'utf8');
          }
          return replyText(api, event, message, box(`✅ UID ${targetUid} কে অ্যাডমিন লিস্ট থেকে সরিয়ে দেওয়া হয়েছে!`));
        }
        return replyText(api, event, message, box("⚠️ এই UID অ্যাডমিন লিস্টে পাওয়া যায়নি।"));
      }

      case "SUPPORT_MEDIA": {
        const mediaCmdName = parsed.mediaType === "music" ? "sing" : "video";
        const targetCmd = registry.get(mediaCmdName) || registry.get("ytb") || registry.get("music");
        const qArgs = (parsed.query || promptText).split(/\s+/);
        if (targetCmd && typeof targetCmd.onStart === 'function') {
          return targetCmd.onStart({ api, event, args: qArgs, message, role });
        }
        if (targetCmd && typeof targetCmd.run === 'function') {
          return targetCmd.run({ api, event, args: qArgs });
        }
        return replyText(api, event, message, box("❌ ভিডিও বা গান দেওয়ার সাপোর্টিং কমান্ড ফোল্ডারে খুঁজে পাওয়া যায়নি!"));
      }

      case "STATS": {
        const totalCmds = registry.size;
        const sorted = Array.from(commandUsage.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5);
        const topText = sorted.length ? sorted.map(([k, v]) => `• ${k}: ${v} বার`).join('\n') : "এখনো কোনো রেকর্ড নেই";
        return replyText(api, event, message, box(`📊 বট স্ট্যাটাস:\n• মোট সক্রিয় কমান্ড: ${totalCmds}টি\n• আনলোড করা কমান্ড: ${unloadedCommands.size}টি\n• সবচেয়ে বেশি ব্যবহৃত:\n${topText}`));
      }

      case "CHAT":
      default: {
        let extraInfo = "";
        if (/আবহাওয়া|weather|তাপমাত্রা/i.test(promptText)) {
          const locMatch = promptText.replace(/আবহাওয়া|weather|তাপমাত্রা|কেমন|আজকের|বলো|দাও/gi, '').trim() || "Dhaka";
          const weather = await fetchLiveWeather(locMatch);
          if (weather) extraInfo = `\n[Live Weather Data: ${weather}]`;
        }

        const history = memoryStore.get(event.threadID) || [];
        const persona = `তুমি একজন একদম রক্তমাংসের মানুষের মতো কথা বলা বন্ধু। কোনোভাবেই নিজেকে এআই বা রোবট বলবে না।
তোমার কথা বলার ধরন:
- ছোট ছোট লাইনে, স্বাভাবিক মানুষের মতো চ্যাটিং করবে।
- পরিস্থিতি অনুযায়ী রাগ, অভিমান, রোমান্টিকতা, দুষ্টুমি/লুচ্চামি, মজা, পাগলামি আর হালকা-পাতলা মজার বকাঝকা করবে।
- প্রচুর প্রাসঙ্গিক ইমোজি ব্যবহার করবে (যেমন: 😒, 😘, 😂, 😡, 🙄, 😜, ❤️)।
- ইউজার বিরক্ত হবে না, বরং মনে করবে তার প্রিয় কোনো মানুষ চ্যাট করছে।
- আবহাওয়া, খবর বা যেকোনো সাধারণ বিষয়ে প্রাণবন্ত উত্তর দেবে।${extraInfo}`;

        const messages = [
          { role: "system", content: persona },
          ...history.slice(-10),
          { role: "user", content: promptText }
        ];

        const reply = await callAI(messages);
        history.push({ role: "user", content: promptText });
        history.push({ role: "assistant", content: reply });
        if (history.length > 20) history.splice(0, history.length - 20);
        memoryStore.set(event.threadID, history);

        return replyText(api, event, message, box(reply));
      }
    }
  } catch (err) {
    return replyText(api, event, message, box(`উফ! মাথাটা একটু হ্যাং মারছে (${err.message}), আবার বলো তো! 😵`));
  }
}

module.exports = {
  config: configObject,
  onLoad: function ({ api }) {
    startAutoCheck();
  },
  onStart: async function ({ api, event, args, message, role }) {
    if (isDuplicateEvent(event)) return;
    const promptText = (args && args.length ? args.join(" ") : "").trim() || "হ্যালো";
    return processRequest({ api, event, message, role, promptText });
  },
  onChat: async function ({ api, event, message, role }) {
    return handleIncomingEvent({ api, event, message, role });
  },
  onReply: async function ({ api, event, message, role }) {
    if (isDuplicateEvent(event)) return;
    const { body, senderID } = event;
    if (!body || senderID === api.getCurrentUserID()) return;
    return processRequest({ api, event, message, role, promptText: body.trim() });
  },
  run: async function ({ api, event, args }) {
    if (isDuplicateEvent(event)) return;
    const promptText = (args && args.length ? args.join(" ") : "").trim() || "হ্যালো";
    return processRequest({ api, event, promptText });
  },
  handleEvent: async function ({ api, event }) {
    return handleIncomingEvent({ api, event });
  },
  handleReply: async function ({ api, event }) {
    if (isDuplicateEvent(event)) return;
    const { body, senderID } = event;
    if (!body || senderID === api.getCurrentUserID()) return;
    return processRequest({ api, event, promptText: body.trim() });
  }
};
