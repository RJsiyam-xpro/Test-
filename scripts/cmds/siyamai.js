const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");

const GROQ_API_KEY = "Gsk_eWic7EeigLvWi5sXZfkTWGdyb3FYoV45goGTA0JZKI08I8jnmmaY";
const GEMINI_API_KEY = "AQ.Ab8RN6JeHWzxzln39dKFtoHH-1AdCPZGiC1RfZPahTmOBY-VQw";

const COMMANDS_DIR = __dirname;
const BACKUP_DIR = path.join(COMMANDS_DIR, "backups");
const HEADER = "👑 𝐒𝐈𝐘𝐀𝐌-𝐇𝐀𝐒𝐀𝐍 👑";
const FOOTER = "🧚‍♀️ 𝐍𝗜𝗝𝗛𝗨𝗠 𝗖𝗛𝗔𝗧𝗕𝗢𝗧";

const memoryStore = new Map();
const commandUsage = new Map();
const spamTracker = new Map();
const unloadedCommands = new Map();
let autoCheckInterval = null;

function box(text) {
  return `${HEADER}\n\n${text}\n\n${FOOTER}`;
}

function getCommandsMap() {
  if (global.GoatBot && global.GoatBot.commands) return global.GoatBot.commands;
  if (global.client && global.client.commands) return global.client.commands;
  return new Map();
}

function getAdminList() {
  if (global.GoatBot && Array.isArray(global.GoatBot.config?.adminBot)) return global.GoatBot.config.adminBot.map(String);
  if (global.config && Array.isArray(global.config.ADMINBOT)) return global.config.ADMINBOT.map(String);
  return [];
}

function isBotAdmin(senderID) {
  return getAdminList().includes(String(senderID));
}

function getAuthorAndStyle() {
  let authorName = "SIYAM-HASAN";
  let styleSample = "";
  try {
    const files = fs.readdirSync(COMMANDS_DIR).filter(f => f.endsWith(".js") && f !== path.basename(__filename));
    for (const file of files) {
      const content = fs.readFileSync(path.join(COMMANDS_DIR, file), "utf8");
      const creditMatch = content.match(/author\s*:\s*["'`]([^"'`]+)["'`]|credits\s*:\s*["'`]([^"'`]+)["'`]/);
      if (creditMatch) {
        authorName = creditMatch[1] || creditMatch[2] || authorName;
      }
      if (!styleSample && content.includes("onStart")) {
        styleSample = content.slice(0, 1400);
      }
      if (authorName !== "SIYAM-HASAN" && styleSample) break;
    }
  } catch (e) {}
  return { authorName, styleSample };
}

async function callAI(messages, isJson = false) {
  if (GROQ_API_KEY) {
    try {
      const payload = {
        model: "llama-3.3-70b-versatile",
        messages,
        temperature: 0.75,
        max_tokens: 4096
      };
      if (isJson) payload.response_format = { type: "json_object" };
      const res = await axios.post("https://api.groq.com/openai/v1/chat/completions", payload, {
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        timeout: 30000
      });
      return res.data.choices[0].message.content;
    } catch (err) {}
  }

  if (GEMINI_API_KEY) {
    try {
      const systemMsg = messages.find(m => m.role === "system")?.content || "";
      const userMsgs = messages
        .filter(m => m.role !== "system")
        .map(m => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
        .join("\n");
      const fullPrompt = `${systemMsg}\n\n${userMsgs}`;
      const res = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,
        {
          contents: [{ parts: [{ text: fullPrompt }] }],
          generationConfig: isJson ? { responseMimeType: "application/json" } : {}
        },
        { timeout: 30000 }
      );
      return res.data.candidates[0].content.parts[0].text;
    } catch (err) {}
  }

  throw new Error("API_KEY_MISSING_OR_FAILED");
}

function reloadCommandFile(filePath) {
  try {
    delete require.cache[require.resolve(filePath)];
    const cmd = require(filePath);
    const cmdName = cmd?.config?.name;
    if (cmdName && typeof cmd.onStart === "function") {
      const cmds = getCommandsMap();
      cmds.set(cmdName, cmd);
      return true;
    }
  } catch (e) {
    return false;
  }
  return false;
}

async function backupFile(filePath) {
  try {
    await fs.ensureDir(BACKUP_DIR);
    const base = path.basename(filePath);
    const dest = path.join(BACKUP_DIR, `${base}.${Date.now()}.bak`);
    await fs.copy(filePath, dest);
  } catch (e) {}
}

async function validateAndRepairCode(rawCode, fileNameHint = "cmd.js") {
  const { authorName, styleSample } = getAuthorAndStyle();
  const sysPrompt = `You are an expert Node.js GoatBot command developer.
Analyze the provided JavaScript command code.
1. Check syntax, braces, incomplete or missing parts, and ensure GoatBot structure (module.exports = { config: { ... }, onStart: async function({ api, event, args, message, usersData, threadsData, commandName, prefix }) { ... } }).
2. Complete missing parts or fix broken code so it loads cleanly without errors.
3. Set "author" in config to "${authorName}".
4. Match this style sample if present:
${styleSample}
5. Do not include comments in the returned code. Return ONLY raw valid JavaScript code with no markdown fences.`;

  const fixed = await callAI([
    { role: "system", content: sysPrompt },
    { role: "user", content: `Filename: ${fileNameHint}\nCode:\n${rawCode}` }
  ]);
  return fixed.replace(/^```(?:javascript|js)?\n?/i, "").replace(/```$/i, "").trim();
}

async function scanAllCommands(autoFix = false) {
  const files = fs.readdirSync(COMMANDS_DIR).filter(f => f.endsWith(".js") && f !== path.basename(__filename));
  const broken = [];
  const fixedList = [];

  for (const file of files) {
    const fullPath = path.join(COMMANDS_DIR, file);
    try {
      const code = fs.readFileSync(fullPath, "utf8");
      new Function(code);
      delete require.cache[require.resolve(fullPath)];
      const mod = require(fullPath);
      if (!mod?.config?.name || typeof mod.onStart !== "function") {
        throw new Error("Invalid GoatBot module structure or missing onStart");
      }
    } catch (err) {
      broken.push({ file, fullPath, error: err.message });
      if (autoFix) {
        try {
          await backupFile(fullPath);
          const oldCode = fs.readFileSync(fullPath, "utf8");
          const repaired = await validateAndRepairCode(oldCode, file);
          fs.writeFileSync(fullPath, repaired, "utf8");
          if (reloadCommandFile(fullPath)) {
            fixedList.push(file);
          }
        } catch (fixErr) {}
      }
    }
  }
  return { total: files.length, broken, fixedList };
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
    if (res.data && !String(res.data).includes("Unknown location")) {
      return String(res.data).trim();
    }
  } catch (e) {}
  return null;
}

async function processRequest({ api, event, message, promptText, usersData, threadsData, commandName, prefix }) {
  const { threadID, senderID, messageID, messageReply } = event;
  const admin = isBotAdmin(senderID);

  const sendReply = async (text) => {
    if (message && typeof message.reply === "function") {
      return message.reply(box(text));
    }
    return api.sendMessage(box(text), threadID, messageID);
  };

  if (!GROQ_API_KEY && !GEMINI_API_KEY) {
    return sendReply("⚠️ ফাইলের ভেতরে GROQ_API_KEY বা GEMINI_API_KEY বসানো হয়নি! আগে এপিআই কী সেট করো।");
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
4. "CREATE_COMMAND": User wants to create and add a new command file (extract "description" and 2-3 character "shortName").
5. "INSTALL_REPLIED": User replied to code/file content and wants to add/install it to the bot.
6. "REPAIR_REPLIED_LINK": User replied to code/file content and wants it fixed and returned as a link (or directly added if requested, extract "shouldAdd": boolean).
7. "DELETE_TEMP": User wants to temporarily delete/remove a command until restart (extract "target").
8. "UNLOAD_ALL": User wants to unload all other commands except this AI file.
9. "RELOAD_ALL": User wants to reload all unloaded commands back.
10. "REMOVE_ADMIN": User wants to remove someone or self from bot admin (extract "targetUid" or "self").
11. "SUPPORT_MEDIA": User asks for a video or YouTube song using existing bot commands (extract "mediaType": "video"|"music", "query").
12. "STATS": User wants command usage statistics or total command count.
13. "CHAT": Normal human conversation, weather, news, jokes, flirting, anger, etc.

Return JSON: {"intent": "...", "query": "...", "description": "...", "shortName": "...", "shouldAdd": false, "target": "...", "mediaType": "...", "targetUid": "..."}`;

    const intentRaw = await callAI([{ role: "system", content: intentPrompt }], true);
    let parsed = { intent: "CHAT" };
    try {
      parsed = JSON.parse(intentRaw);
    } catch (e) {}

    const adminOnlyIntents = [
      "CHECK_COMMANDS", "FIX_COMMANDS", "CREATE_COMMAND",
      "INSTALL_REPLIED", "REPAIR_REPLIED_LINK", "DELETE_TEMP",
      "UNLOAD_ALL", "RELOAD_ALL", "REMOVE_ADMIN"
    ];

    if (adminOnlyIntents.includes(parsed.intent) && !admin) {
      return sendReply("এই কাজগুলা শুধু আমার বসের (বট অ্যাডমিন) জন্য! তোর পারমিশন নাই, সাধারণ কথা বল। 😏");
    }

    const cmds = getCommandsMap();

    switch (parsed.intent) {
      case "CHECK_COMMANDS": {
        const res = await scanAllCommands(false);
        if (res.broken.length === 0) {
          return sendReply(`✅ সব ঠিক আছে! মোট ${res.total}টি কমান্ড চেক করা হয়েছে, কোনো সমস্যা পাওয়া যায়নি।`);
        }
        const list = res.broken.map((b, i) => `${i + 1}. ${b.file} (${b.error})`).join("\n");
        return sendReply(`⚠️ মোট ${res.total}টি ফাইলের মধ্যে ${res.broken.length}টিতে সমস্যা পাওয়া গেছে:\n\n${list}\n\nঠিক করতে বললে এখনই ঠিক করে দিচ্ছি!`);
      }

      case "FIX_COMMANDS": {
        const res = await scanAllCommands(true);
        if (res.broken.length === 0) {
          return sendReply("✅ কোনো ফাইলেই সমস্যা নেই, সব আগে থেকেই ঠিক আছে!");
        }
        return sendReply(`🛠️ সফলভাবে ${res.fixedList.length}টি ফাইল মেরামত করে রিস্টার্ট ছাড়াই লোড করা হয়েছে:\n- ${res.fixedList.join("\n- ")}`);
      }

      case "SEARCH_COMMANDS": {
        const q = (parsed.query || "").toLowerCase();
        const allCmds = Array.from(cmds.keys());
        const matched = q ? allCmds.filter(c => c.toLowerCase().startsWith(q) || c.toLowerCase().includes(q)) : allCmds;
        return sendReply(`📂 "${q || "সব"}" দিয়ে মোট ${matched.length}টি কমান্ড পাওয়া গেছে:\n${matched.join(", ") || "কিছুই পাওয়া যায়নি"}`);
      }

      case "CREATE_COMMAND": {
        const { authorName, styleSample } = getAuthorAndStyle();
        let shortName = (parsed.shortName || "cmd").replace(/[^a-zA-Z0-9]/g, "").toLowerCase().slice(0, 3);
        if (shortName.length < 2) shortName = "cm" + Math.floor(Math.random() * 9);

        const genPrompt = `Write a complete, working GoatBot command file in JavaScript.
Task: ${parsed.description || promptText}
Requirements:
- config.name MUST be "${shortName}" (2 or 3 characters only)
- config.author MUST be "${authorName}"
- Must export module.exports = { config: { ... }, onStart: async function({ api, event, args, message }) { ... } }
- Follow this style sample if present:
${styleSample}
- Handle errors gracefully without crashing.
- Do not include comments in the code. Return ONLY raw JavaScript code, no markdown backticks.`;

        let code = await callAI([{ role: "system", content: genPrompt }]);
        code = code.replace(/^```(?:javascript|js)?\n?/i, "").replace(/```$/i, "").trim();
        const filePath = path.join(COMMANDS_DIR, `${shortName}.js`);
        fs.writeFileSync(filePath, code, "utf8");
        const loaded = reloadCommandFile(filePath);
        if (loaded) {
          return sendReply(`✅ নতুন কমান্ড "${shortName}.js" তৈরি করে বটে সফলভাবে অ্যাড করা হয়েছে!`);
        } else {
          await backupFile(filePath);
          const repaired = await validateAndRepairCode(code, `${shortName}.js`);
          fs.writeFileSync(filePath, repaired, "utf8");
          reloadCommandFile(filePath);
          return sendReply(`✅ নতুন কমান্ড "${shortName}.js" তৈরি ও অটো-ফিক্স করে অ্যাড করা হয়েছে!`);
        }
      }

      case "INSTALL_REPLIED": {
        if (!messageReply || !messageReply.body) {
          return sendReply("❌ যে কোড বা ফাইলটি অ্যাড করতে চাও সেটিতে রিপ্লাই দিয়ে বলো!");
        }
        const fixedCode = await validateAndRepairCode(messageReply.body, "cmd.js");
        const nameMatch = fixedCode.match(/name\s*:\s*["'`]([^"'`]+)["'`]/);
        let cmdName = nameMatch ? nameMatch[1].replace(/[^a-zA-Z0-9]/g, "").toLowerCase().slice(0, 3) : "";
        if (cmdName.length < 2) cmdName = "in" + Math.floor(Math.random() * 9);
        const filePath = path.join(COMMANDS_DIR, `${cmdName}.js`);
        if (fs.existsSync(filePath)) await backupFile(filePath);
        fs.writeFileSync(filePath, fixedCode, "utf8");
        reloadCommandFile(filePath);
        return sendReply(`✅ ফাইলটি যাচাই ও তোমার বটের উপযোগী করে "${cmdName}.js" নামে সফলভাবে ইনস্টল করা হয়েছে!`);
      }

      case "REPAIR_REPLIED_LINK": {
        if (!messageReply || !messageReply.body) {
          return sendReply("❌ যে ফাইলের কোড ঠিক করতে চাও সেটিতে রিপ্লাই দাও!");
        }
        const fixedCode = await validateAndRepairCode(messageReply.body, "fix.js");
        if (parsed.shouldAdd) {
          const nameMatch = fixedCode.match(/name\s*:\s*["'`]([^"'`]+)["'`]/);
          let cmdName = nameMatch ? nameMatch[1].replace(/[^a-zA-Z0-9]/g, "").toLowerCase().slice(0, 3) : "";
          if (cmdName.length < 2) cmdName = "fx" + Math.floor(Math.random() * 9);
          const filePath = path.join(COMMANDS_DIR, `${cmdName}.js`);
          if (fs.existsSync(filePath)) await backupFile(filePath);
          fs.writeFileSync(filePath, fixedCode, "utf8");
          reloadCommandFile(filePath);
          return sendReply(`✅ কোডটি ঠিক করে সরাসরি "${cmdName}.js" হিসেবে বটে অ্যাড করে দিয়েছি!`);
        }
        const link = await uploadPastebinLink(fixedCode);
        if (link) {
          return sendReply(`✅ তোমার ফাইলটি সম্পূর্ণ ঠিক করা হয়েছে! লিংক থেকে দেখে নাও:\n${link}`);
        } else {
          return sendReply(`✅ ফাইল ঠিক করা হয়েছে:\n\n${fixedCode.slice(0, 3200)}`);
        }
      }

      case "DELETE_TEMP": {
        const target = (parsed.target || "").toLowerCase().trim();
        let foundKey = null;
        for (const key of cmds.keys()) {
          if (key.toLowerCase() === target) {
            foundKey = key;
            break;
          }
        }
        if (!foundKey) {
          return sendReply(`❌ "${target}" নামে কোনো কমান্ড চালু নেই।`);
        }
        unloadedCommands.set(foundKey, cmds.get(foundKey));
        cmds.delete(foundKey);
        return sendReply(`🗑️ "${foundKey}" কমান্ডটি সাময়িকভাবে ডিলিট করা হয়েছে। রিস্টার্ট দিলে বা লোড করতে বললে আবার চলে আসবে!`);
      }

      case "UNLOAD_ALL": {
        const selfName = module.exports.config.name;
        let count = 0;
        for (const [key, val] of cmds.entries()) {
          if (key !== selfName) {
            unloadedCommands.set(key, val);
            cmds.delete(key);
            count++;
          }
        }
        return sendReply(`🔒 সব কমান্ড (${count}টি) আনলোড করা হয়েছে! এখন শুধু আমি একাই সচল আছি।`);
      }

      case "RELOAD_ALL": {
        for (const [key, val] of unloadedCommands.entries()) {
          cmds.set(key, val);
        }
        unloadedCommands.clear();
        const files = fs.readdirSync(COMMANDS_DIR).filter(f => f.endsWith(".js"));
        for (const f of files) {
          reloadCommandFile(path.join(COMMANDS_DIR, f));
        }
        return sendReply("🔓 সব কমান্ড আবার লোড করা হয়েছে! এখন সব আগের মতো কাজ করবে।");
      }

      case "REMOVE_ADMIN": {
        const targetUid = parsed.targetUid === "self" || !parsed.targetUid ? String(senderID) : String(parsed.targetUid).replace(/[^0-9]/g, "");
        if (global.GoatBot?.config?.adminBot) {
          const idx = global.GoatBot.config.adminBot.map(String).indexOf(targetUid);
          if (idx !== -1) {
            global.GoatBot.config.adminBot.splice(idx, 1);
            return sendReply(`✅ UID ${targetUid} কে অ্যাডমিন লিস্ট থেকে সরিয়ে দেওয়া হয়েছে!`);
          }
        }
        if (global.config?.ADMINBOT) {
          const idx = global.config.ADMINBOT.map(String).indexOf(targetUid);
          if (idx !== -1) {
            global.config.ADMINBOT.splice(idx, 1);
            if (global.configPath && fs.existsSync(global.configPath)) {
              const cfg = require(global.configPath);
              cfg.ADMINBOT = global.config.ADMINBOT;
              fs.writeFileSync(global.configPath, JSON.stringify(cfg, null, 2), "utf8");
            }
            return sendReply(`✅ UID ${targetUid} কে অ্যাডমিন লিস্ট থেকে সরিয়ে দেওয়া হয়েছে!`);
          }
        }
        return sendReply("⚠️ এই UID অ্যাডমিন লিস্টে পাওয়া যায়নি।");
      }

      case "SUPPORT_MEDIA": {
        const mediaCmdName = parsed.mediaType === "music" ? "sing" : "video";
        const targetCmd = cmds.get(mediaCmdName) || cmds.get("ytb") || cmds.get("music");
        if (targetCmd && typeof targetCmd.onStart === "function") {
          const qArgs = (parsed.query || promptText).split(/\s+/);
          return targetCmd.onStart({ api, event, args: qArgs, message, usersData, threadsData, commandName: mediaCmdName, prefix });
        }
        return sendReply("❌ ভিডিও বা গান দেওয়ার সাপোর্টিং কমান্ড ফোল্ডারে খুঁজে পাওয়া যায়নি!");
      }

      case "STATS": {
        const totalCmds = cmds.size;
        const sorted = Array.from(commandUsage.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5);
        const topText = sorted.length ? sorted.map(([k, v]) => `• ${k}: ${v} বার`).join("\n") : "এখনো কোনো রেকর্ড নেই";
        return sendReply(`📊 বট স্ট্যাটাস:\n• মোট সক্রিয় কমান্ড: ${totalCmds}টি\n• আনলোড করা কমান্ড: ${unloadedCommands.size}টি\n• সবচেয়ে বেশি ব্যবহৃত:\n${topText}`);
      }

      case "CHAT":
      default: {
        let extraInfo = "";
        if (/আবহাওয়া|weather|তাপমাত্রা/i.test(promptText)) {
          const locMatch = promptText.replace(/আবহাওয়া|weather|তাপমাত্রা|কেমন|আজকের|বলো|দাও/gi, "").trim() || "Dhaka";
          const weather = await fetchLiveWeather(locMatch);
          if (weather) extraInfo = `\n[Live Weather Data: ${weather}]`;
        }

        const history = memoryStore.get(threadID) || [];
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
        memoryStore.set(threadID, history);

        return sendReply(reply);
      }
    }
  } catch (err) {
    return sendReply(`উফ! মাথাটা একটু হ্যাং মারছে (${err.message}), আবার বলো তো! 😵`);
  }
}

module.exports = {
  config: {
    name: "siyamai",
    aliases: ["siyai", "sy"],
    version: "3.0.0",
    author: "SIYAM-HASAN",
    countDown: 2,
    role: 0,
    description: "স্বয়ংক্রিয় এআই ব্রেইন এবং ফুল বট কন্ট্রোল সিস্টেম",
    category: "system",
    guide: {
      bn: "{pn} [বার্তা বা কমান্ড]"
    }
  },

  onLoad: function() {
    if (autoCheckInterval) clearInterval(autoCheckInterval);
    autoCheckInterval = setInterval(async () => {
      try {
        await scanAllCommands(true);
      } catch (e) {}
    }, 10 * 60 * 1000);
  },

  onStart: async function({ api, event, args, message, usersData, threadsData, commandName, prefix }) {
    const promptText = args.join(" ").trim() || "হ্যালো";
    return processRequest({ api, event, message, promptText, usersData, threadsData, commandName, prefix });
  },

  onChat: async function({ api, event, message, usersData, threadsData, prefix }) {
    const { body, senderID, messageReply } = event;
    if (!body || senderID === api.getCurrentUserID()) return;

    const now = Date.now();
    const userSpam = spamTracker.get(senderID) || [];
    const recent = userSpam.filter(t => now - t < 10000);
    recent.push(now);
    spamTracker.set(senderID, recent);
    if (recent.length > 6 && !isBotAdmin(senderID)) {
      const msg = box("এই! এত স্প্যাম করিস ক্যান? একটু থাম, নাইলে ব্লক খাবি কিন্তু! 😒");
      return message?.reply ? message.reply(msg) : api.sendMessage(msg, event.threadID, event.messageID);
    }

    const activePrefix = prefix || global.GoatBot?.config?.prefix || global.config?.PREFIX || ",";
    if (body.startsWith(activePrefix)) {
      const cmdName = body.slice(activePrefix.length).trim().split(/\s+/)[0].toLowerCase();
      commandUsage.set(cmdName, (commandUsage.get(cmdName) || 0) + 1);
    }

    const triggers = ["siyamai", "siyai", "smai", "ai"];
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

    return processRequest({ api, event, message, promptText, usersData, threadsData, prefix: activePrefix });
  },

  onReply: async function({ api, event, message, usersData, threadsData }) {
    const { body, senderID } = event;
    if (!body || senderID === api.getCurrentUserID()) return;
    return processRequest({ api, event, message, promptText: body.trim(), usersData, threadsData });
  }
};
