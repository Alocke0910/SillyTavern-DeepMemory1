// ╔═══════════════════════════════════════════════════════════╗
// ║          SillyTavern-DeepMemory  v0.1.0                  ║
// ║          深度记忆插件 — 主入口                              ║
// ╚═══════════════════════════════════════════════════════════╝

import {
    extension_settings,
    getContext,
    renderExtensionTemplateAsync,
    setExtensionPrompt,
    extension_prompt_types,
} from "../../../extensions.js";

import {
    saveSettingsDebounced,
    eventSource,
    event_types,
    generateQuietPrompt,
    getRequestHeaders,
} from "../../../../script.js";

// ──────────────── 常量 ────────────────
const MODULE_NAME    = "SillyTavern-DeepMemory";
const LOG_PREFIX     = "[DeepMemory]";
const DEBUG          = true;

function log(...args) { if (DEBUG) console.log(LOG_PREFIX, ...args); }
function warn(...args) { console.warn(LOG_PREFIX, ...args); }

// ──────────────── 默认提取提示词 ────────────────
const DEFAULT_EXTRACTION_PROMPT = `你是一个专业的叙事记忆分析师。请仔细阅读下方最新一轮对话，提取其中所有关键信息。

【当前已知状态】
- 地点：{{current_location}}
- 时间：{{current_time}}
- 服装：{{current_costume}}

【本轮对话】
{{latest_dialogue}}

请严格以下方JSON格式返回（只输出JSON，不加任何解释）：
{
  "current": {
    "location": "角色当前所在地点（无变化写null）",
    "time": "故事内当前时间（无变化写null）",
    "costume": "角色当前穿着（无变化写null）",
    "new_todos": ["新增待办事项"],
    "completed_todos": ["已完成的待办事项"]
  },
  "summary": "本轮摘要（50-100字，含关键事件与情感变化）",
  "items": [
    { "name": "物品名", "description": "描述", "holder": "持有者", "location": "位置", "action": "new|update|remove" }
  ],
  "locations": [
    { "name": "地点名", "parent": "上级大地点或null", "description": "简要描述" }
  ],
  "characters": [
    { "name": "姓名", "gender": "性别", "height_weight": "身高体重", "appearance": "外貌", "personality": "性格", "identity": "身份", "relationship": "与user关系" }
  ],
  "world_update": "新揭示的世界观信息或null",
  "user_update": "关于user角色的新发现或null",
  "important_char_updates": { "角色名": "该角色新信息" },
  "relationship_changes": [
    { "char1": "角色1", "char2": "角色2", "relation": "关系", "change": "变化说明" }
  ]
}`;

const DEFAULT_SUMMARY_PROMPT = `请将以下多轮对话摘要压缩成一段精炼的叙事概要（200-300字），保留所有关键事件、人物变化和地点转移：

{{chat_history}}`;

// ──────────────── 默认设置 ────────────────
const defaultSettings = {
    enabled: true,

    // 提取频率
    extractionInterval: 1,        // 每N轮提取一次

    // 提取 API 配置
    extractionApiSource: "current", // "current" | "custom"
    customExtractApiUrl: "",
    customExtractApiKey: "",
    customExtractModel: "",

    // 自动摘要 API 配置
    autoSummaryEnabled: true,
    summaryApiSource: "current",   // "current" | "custom"
    customSummaryApiUrl: "",
    customSummaryApiKey: "",
    customSummaryModel: "",
    summaryChunkSize: 20,          // 每20条合并做一次摘要

    // 向量记忆
    vectorEnabled: false,
    vectorApiUrl: "",
    vectorApiKey: "",
    vectorModel: "text-embedding-ada-002",
    vectorTopK: 5,
    vectorAutoInject: true,        // 自动注入相关记忆

    // 提示词模板
    extractionPrompt: DEFAULT_EXTRACTION_PROMPT,
    summaryPrompt: DEFAULT_SUMMARY_PROMPT,

    // 注入设置
    injectionEnabled: true,
    injectionPosition: 1,          // 注入位置深度
    injectionTemplate: `[📝 DeepMemory 记忆系统]
当前地点：{{location}}
当前时间：{{time}}
当前服装：{{costume}}
待办事项：{{todos}}

[近期摘要]
{{recent_summaries}}

[关键信息]
已知角色：{{known_characters}}
持有物品：{{held_items}}

{{vector_recall}}`,

    // 重要人物（用户自定义跟踪的角色名列表）
    importantCharacters: [],

    // 美化设置
    theme: "default",              // "default" | "dark" | "midnight" | "sakura" | "ocean"
    fontSize: 14,
    accentColor: "#7c5cbf",
    panelOpacity: 0.95,
    enableAnimations: true,
};

// ──────────────── 每个Chat独立的记忆数据结构 ────────────────
function createEmptyMemoryData() {
    return {
        // == 当前 ==
        current: {
            location: "",
            time: "",
            costume: "",
            todos: [],           // [{ id, text, done }]
        },

        // == 聊天记录 ==
        chatLogs: [],            // [{ turn, userMsg, aiMsg, summary, timestamp }]
        compressedSummaries: [],  // 被压缩过的摘要合集

        // == 状态栏 ==
        items: [],               // [{ id, name, description, holder, location }]
        locations: [],           // [{ id, name, parent, description, subLocations[] }]
        characters: [],          // [{ id, name, gender, heightWeight, appearance, personality, identity, relationship }]

        // == 世界观 ==
        worldSetting: "",        // 逐步累积的世界观文本
        userProfile: {           // user 的人设/爱好
            notes: "",
            hobbies: [],
            personality: "",
        },
        importantCharProfiles: {},  // { "角色名": { notes, hobbies, personality } }
        relationships: [],          // [{ char1, char2, relation, change, timestamp }]

        // == 向量记忆 ==
        vectorMemories: [],      // [{ id, text, embedding, metadata, timestamp }]

        // == 元数据 ==
        turnCount: 0,
        lastExtractionTurn: 0,
        lastSummaryTurn: 0,
        createdAt: Date.now(),
    };
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 1: 数据存储管理                    ║
// ╚═══════════════════════════════════════════════════╝

class StorageManager {
    /** 获取插件全局设置 */
    static getSettings() {
        if (!extension_settings[MODULE_NAME]) {
            extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
        }
        return extension_settings[MODULE_NAME];
    }

    /** 保存插件全局设置 */
    static saveSettings() {
        saveSettingsDebounced();
        log("设置已保存");
    }

    /** 获取当前聊天的记忆数据 */
    static getMemoryData() {
        const ctx = getContext();
        if (!ctx.chatMetadata) return createEmptyMemoryData();
        if (!ctx.chatMetadata.deepMemory) {
            ctx.chatMetadata.deepMemory = createEmptyMemoryData();
        }
        return ctx.chatMetadata.deepMemory;
    }

    /** 保存当前聊天的记忆数据 */
    static async saveMemoryData(data) {
        const ctx = getContext();
        if (!ctx.chatMetadata) return;
        ctx.chatMetadata.deepMemory = data;
        // 触发酒馆自带的元数据保存
        try {
            await ctx.saveChat();
        } catch (e) {
            warn("保存记忆数据失败:", e);
        }
    }

    /** 导出记忆为 JSON 文件（备份用） */
    static exportMemory() {
        const data = this.getMemoryData();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement("a");
        a.href     = url;
        a.download = `deep-memory-export-${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
    }

    /** 导入记忆 JSON 文件 */
    static async importMemory(file) {
        const text = await file.text();
        const data = JSON.parse(text);
        await this.saveMemoryData(data);
        log("记忆数据已导入");
    }
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 2: 记忆提取器                      ║
// ╚═══════════════════════════════════════════════════╝

class MemoryExtractor {

    /**
     * 核心提取流程
     * @param {string} userMsg  用户消息
     * @param {string} aiMsg    AI回复
     */
    static async extract(userMsg, aiMsg) {
        const settings = StorageManager.getSettings();
        const memory   = StorageManager.getMemoryData();

        // 构建提取提示词
        const prompt = this._buildPrompt(userMsg, aiMsg, memory, settings);

        // 调用 LLM 获取结构化数据
        let rawResult;
        try {
            if (settings.extractionApiSource === "current") {
                rawResult = await generateQuietPrompt(prompt, false, false);
            } else {
                rawResult = await this._callCustomApi(prompt, {
                    url: settings.customExtractApiUrl,
                    key: settings.customExtractApiKey,
                    model: settings.customExtractModel,
                });
            }
        } catch (err) {
            warn("提取 API 调用失败:", err);
            return null;
        }

        // 解析 JSON
        const parsed = this._parseJSON(rawResult);
        if (!parsed) {
            warn("提取结果解析失败，原始返回:", rawResult);
            return null;
        }

        // 写入记忆
        this._applyExtraction(parsed, memory, userMsg, aiMsg);

        // 持久化
        await StorageManager.saveMemoryData(memory);

        log("记忆提取完成，第", memory.turnCount, "轮");
        return parsed;
    }

    /** 构建提取提示词 */
    static _buildPrompt(userMsg, aiMsg, memory, settings) {
        let tpl = settings.extractionPrompt || DEFAULT_EXTRACTION_PROMPT;
        tpl = tpl
            .replace("{{latest_dialogue}}", `User：${userMsg}\nAI：${aiMsg}`)
            .replace("{{current_location}}", memory.current.location || "未知")
            .replace("{{current_time}}",     memory.current.time     || "未知")
            .replace("{{current_costume}}",  memory.current.costume  || "未知");
        return tpl;
    }

    /** 调用自定义 API (OpenAI 兼容格式) */
    static async _callCustomApi(prompt, config) {
        const resp = await fetch(config.url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${config.key}`,
            },
            body: JSON.stringify({
                model: config.model,
                messages: [{ role: "user", content: prompt }],
                temperature: 0.05,
                max_tokens: 2000,
            }),
        });
        if (!resp.ok) throw new Error(`API 返回 ${resp.status}`);
        const json = await resp.json();
        return json.choices?.[0]?.message?.content || "";
    }

    /** 从返回文本中提取 JSON */
    static _parseJSON(text) {
        try {
            // 尝试匹配 ```json ... ``` 或直接 { ... }
            const match = text.match(/```json\s*([\s\S]*?)```/) || text.match(/(\{[\s\S]*\})/);
            if (match) return JSON.parse(match[1]);
        } catch (e) { /* ignore */ }
        return null;
    }

    /** 将提取结果写入记忆数据 */
    static _applyExtraction(parsed, memory, userMsg, aiMsg) {
        memory.turnCount++;

        // ── 1. 更新当前状态 ──
        if (parsed.current) {
            const c = parsed.current;
            if (c.location) memory.current.location = c.location;
            if (c.time)     memory.current.time     = c.time;
            if (c.costume)  memory.current.costume  = c.costume;

            // 待办事项
            if (c.new_todos?.length) {
                c.new_todos.forEach(t => {
                    memory.current.todos.push({
                        id: _uuid(), text: t, done: false
                    });
                });
            }
            if (c.completed_todos?.length) {
                c.completed_todos.forEach(ct => {
                    const item = memory.current.todos.find(t => t.text === ct);
                    if (item) item.done = true;
                });
            }
        }

        // ── 2. 聊天记录 ──
        memory.chatLogs.push({
            turn:      memory.turnCount,
            userMsg:   userMsg.substring(0, 500),   // 截断防止过长
            aiMsg:     aiMsg.substring(0, 500),
            summary:   parsed.summary || "",
            timestamp: Date.now(),
        });

        // ── 3. 物品更新 ──
        if (parsed.items?.length) {
            for (const item of parsed.items) {
                const existing = memory.items.find(i => i.name === item.name);
                if (item.action === "remove") {
                    memory.items = memory.items.filter(i => i.name !== item.name);
                } else if (existing) {
                    if (item.description) existing.description = item.description;
                    if (item.holder)      existing.holder      = item.holder;
                    if (item.location)    existing.location     = item.location;
                } else {
                    memory.items.push({
                        id: _uuid(),
                        name: item.name,
                        description: item.description || "",
                        holder: item.holder || "",
                        location: item.location || "",
                    });
                }
            }
        }

        // ── 4. 地点更新（自动层级构建） ──
        if (parsed.locations?.length) {
            for (const loc of parsed.locations) {
                const existing = memory.locations.find(l => l.name === loc.name);
                if (!existing) {
                    memory.locations.push({
                        id: _uuid(),
                        name: loc.name,
                        parent: loc.parent || null,
                        description: loc.description || "",
                        subLocations: [],
                    });
                } else {
                    if (loc.description) existing.description = loc.description;
                    if (loc.parent)      existing.parent      = loc.parent;
                }
                // 自动维护 parent-child 关系
                if (loc.parent) {
                    let parentLoc = memory.locations.find(l => l.name === loc.parent);
                    if (!parentLoc) {
                        parentLoc = {
                            id: _uuid(),
                            name: loc.parent,
                            parent: null,
                            description: "",
                            subLocations: [],
                        };
                        memory.locations.push(parentLoc);
                    }
                    if (!parentLoc.subLocations.includes(loc.name)) {
                        parentLoc.subLocations.push(loc.name);
                    }
                }
            }
        }

        // ── 5. 人物更新 ──
        if (parsed.characters?.length) {
            for (const char of parsed.characters) {
                const existing = memory.characters.find(c => c.name === char.name);
                if (!existing) {
                    memory.characters.push({
                        id: _uuid(),
                        name:         char.name,
                        gender:       char.gender       || "",
                        heightWeight: char.height_weight || "",
                        appearance:   char.appearance    || "",
                        personality:  char.personality   || "",
                        identity:     char.identity      || "",
                        relationship: char.relationship  || "",
                    });
                } else {
                    // 智能合并：新值覆盖旧值，null 不覆盖
                    const fields = ["gender","heightWeight","appearance","personality","identity","relationship"];
                    const srcMap = {
                        gender: "gender", heightWeight: "height_weight",
                        appearance: "appearance", personality: "personality",
                        identity: "identity", relationship: "relationship"
                    };
                    for (const f of fields) {
                        const src = char[srcMap[f] || f];
                        if (src) existing[f] = src;
                    }
                }
            }
        }

        // ── 6. 世界观 ──
        if (parsed.world_update) {
            memory.worldSetting += (memory.worldSetting ? "\n" : "") + parsed.world_update;
        }

        // ── 7. User 人设 ──
        if (parsed.user_update) {
            memory.userProfile.notes += (memory.userProfile.notes ? "\n" : "") + parsed.user_update;
        }

        // ── 8. 重要人物信息 ──
        if (parsed.important_char_updates) {
            for (const [name, info] of Object.entries(parsed.important_char_updates)) {
                if (!info) continue;
                if (!memory.importantCharProfiles[name]) {
                    memory.importantCharProfiles[name] = { notes: "", hobbies: [], personality: "" };
                }
                memory.importantCharProfiles[name].notes += "\n" + info;
            }
        }

        // ── 9. 关系网 ──
        if (parsed.relationship_changes?.length) {
            for (const rel of parsed.relationship_changes) {
                const existing = memory.relationships.find(
                    r => (r.char1 === rel.char1 && r.char2 === rel.char2) ||
                         (r.char1 === rel.char2 && r.char2 === rel.char1)
                );
                if (existing) {
                    existing.relation  = rel.relation;
                    existing.change    = rel.change;
                    existing.timestamp = Date.now();
                } else {
                    memory.relationships.push({
                        char1: rel.char1,
                        char2: rel.char2,
                        relation: rel.relation,
                        change: rel.change || "",
                        timestamp: Date.now(),
                    });
                }
            }
        }
    }
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 3: 向量记忆引擎                    ║
// ╚═══════════════════════════════════════════════════╝

class VectorEngine {

    /** 获取文本嵌入向量 */
    static async getEmbedding(text) {
        const s = StorageManager.getSettings();
        if (!s.vectorEnabled || !s.vectorApiUrl) return null;

        try {
            const resp = await fetch(s.vectorApiUrl, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${s.vectorApiKey}`,
                },
                body: JSON.stringify({
                    model: s.vectorModel,
                    input: text,
                }),
            });
            const json = await resp.json();
            return json.data?.[0]?.embedding || null;
        } catch (e) {
            warn("向量 API 调用失败:", e);
            return null;
        }
    }

    /** 余弦相似度 */
    static cosineSim(a, b) {
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            na  += a[i] * a[i];
            nb  += b[i] * b[i];
        }
        return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-8);
    }

    /** 将一段文本存入向量库 */
    static async addMemory(text, metadata = {}) {
        const embedding = await this.getEmbedding(text);
        if (!embedding) return;

        const memory = StorageManager.getMemoryData();
        memory.vectorMemories.push({
            id: _uuid(),
            text,
            embedding,
            metadata,
            timestamp: Date.now(),
        });
        await StorageManager.saveMemoryData(memory);
        log("向量记忆已添加，当前总数:", memory.vectorMemories.length);
    }

    /** 检索最相关的 Top-K 记忆片段 */
    static async search(query, topK) {
        const s = StorageManager.getSettings();
        topK = topK || s.vectorTopK || 5;

        const queryEmb = await this.getEmbedding(query);
        if (!queryEmb) return [];

        const memory = StorageManager.getMemoryData();
        const scored = memory.vectorMemories.map(m => ({
            ...m,
            score: this.cosineSim(queryEmb, m.embedding),
        }));
        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, topK);
    }
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 4: 自动摘要器                      ║
// ╚═══════════════════════════════════════════════════╝

class Summarizer {

    /** 对超过阈值的旧聊天记录进行压缩摘要 */
    static async compressOldLogs() {
        const settings = StorageManager.getSettings();
        if (!settings.autoSummaryEnabled) return;

        const memory = StorageManager.getMemoryData();
        const chunkSize = settings.summaryChunkSize || 20;

        // 只当未压缩的条目超过 chunkSize 时才压缩
        const uncompressedLogs = memory.chatLogs.slice(memory.lastSummaryTurn);
        if (uncompressedLogs.length < chunkSize) return;

        // 取前 chunkSize 条做压缩
        const toCompress = uncompressedLogs.slice(0, chunkSize);
        const chatText = toCompress.map(l =>
            `[第${l.turn}轮] ${l.summary || l.userMsg}`
        ).join("\n");

        let prompt = (settings.summaryPrompt || DEFAULT_SUMMARY_PROMPT)
            .replace("{{chat_history}}", chatText);

        let result;
        try {
            if (settings.summaryApiSource === "current") {
                result = await generateQuietPrompt(prompt, false, false);
            } else {
                result = await MemoryExtractor._callCustomApi(prompt, {
                    url: settings.customSummaryApiUrl,
                    key: settings.customSummaryApiKey,
                    model: settings.customSummaryModel,
                });
            }
        } catch (e) {
            warn("摘要 API 调用失败:", e);
            return;
        }

        if (result) {
            memory.compressedSummaries.push({
                turnRange: `${toCompress[0].turn}-${toCompress[toCompress.length - 1].turn}`,
                summary: result.trim(),
                timestamp: Date.now(),
            });
            memory.lastSummaryTurn += chunkSize;
            await StorageManager.saveMemoryData(memory);
            log("旧日志已压缩摘要");
        }
    }
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 5: Prompt 注入器                   ║
// ╚═══════════════════════════════════════════════════╝

class MemoryInjector {

    /** 构建注入文本并写入 AI 上下文 */
    static async inject() {
        const settings = StorageManager.getSettings();
        if (!settings.injectionEnabled) return;

        const memory = StorageManager.getMemoryData();
        let tpl = settings.injectionTemplate;

        // 基础变量替换
        tpl = tpl
            .replace("{{location}}", memory.current.location || "未知")
            .replace("{{time}}",     memory.current.time     || "未知")
            .replace("{{costume}}",  memory.current.costume  || "未知")
            .replace("{{todos}}",    memory.current.todos
                .filter(t => !t.done).map(t => t.text).join("、") || "无");

        // 近期摘要（最近5轮）
        const recentSummaries = memory.chatLogs
            .slice(-5)
            .map(l => `[第${l.turn}轮] ${l.summary}`)
            .join("\n");
        tpl = tpl.replace("{{recent_summaries}}", recentSummaries || "暂无");

        // 已知角色
        const charList = memory.characters
            .map(c => `${c.name}(${c.identity || "?"}, ${c.relationship || "?"})`)
            .join("、");
        tpl = tpl.replace("{{known_characters}}", charList || "暂无");

        // 持有物品
        const heldItems = memory.items
            .filter(i => i.holder?.toLowerCase() === "user" || i.holder === "{{user}}")
            .map(i => i.name)
            .join("、");
        tpl = tpl.replace("{{held_items}}", heldItems || "无");

        // 向量检索召回
        let vectorRecall = "";
        if (settings.vectorEnabled && settings.vectorAutoInject) {
            // 用最后一条 AI 消息作为查询
            const lastLog = memory.chatLogs[memory.chatLogs.length - 1];
            if (lastLog) {
                const results = await VectorEngine.search(lastLog.aiMsg || lastLog.summary, settings.vectorTopK);
                if (results.length) {
                    vectorRecall = "[向量检索 - 相关历史记忆]\n" +
                        results.map((r, i) => `${i + 1}. (相似度${(r.score * 100).toFixed(1)}%) ${r.text}`).join("\n");
                }
            }
        }
        tpl = tpl.replace("{{vector_recall}}", vectorRecall);

        // 注入到 AI 上下文
        setExtensionPrompt(
            MODULE_NAME,
            tpl.trim(),
            extension_prompt_types.IN_PROMPT,
            settings.injectionPosition
        );
        log("记忆已注入 prompt");
    }
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 6: UI 渲染                        ║
// ╚═══════════════════════════════════════════════════╝

/** 构建主面板 HTML */
function buildMainHTML() {
    return `
    <div id="dm-extension-block" class="extension_block">
        <div class="dm-header" id="dm-toggle-header">
            <span class="dm-logo">🧠</span>
            <span class="dm-title">DeepMemory 深度记忆</span>
            <label class="dm-switch">
                <input type="checkbox" id="dm-enabled-toggle">
                <span class="dm-slider"></span>
            </label>
            <span class="dm-collapse-btn" id="dm-collapse-btn">▼</span>
        </div>

        <div class="dm-body" id="dm-body">

            <!-- ===== 五大选项卡 ===== -->
            <div class="dm-tab-bar">
                <button class="dm-tab active" data-tab="current">📍 当前</button>
                <button class="dm-tab" data-tab="chatlog">💬 聊天记录</button>
                <button class="dm-tab" data-tab="statusbar">📊 状态栏</button>
                <button class="dm-tab" data-tab="worldview">🌍 世界观</button>
                <button class="dm-tab" data-tab="settings">⚙️ 设置</button>
            </div>

            <!-- ========== Tab 1: 当前 ========== -->
            <div class="dm-tab-content active" data-tab-content="current">
                <div class="dm-card">
                    <h4>📍 当前地点</h4>
                    <div class="dm-value dm-editable" id="dm-cur-location" contenteditable="true">未知</div>
                </div>
                <div class="dm-card">
                    <h4>🕐 当前时间</h4>
                    <div class="dm-value dm-editable" id="dm-cur-time" contenteditable="true">未知</div>
                </div>
                <div class="dm-card">
                    <h4>👗 当前服装</h4>
                    <div class="dm-value dm-editable" id="dm-cur-costume" contenteditable="true">未知</div>
                </div>
                <div class="dm-card">
                    <h4>📋 待办事项</h4>
                    <ul id="dm-todo-list"></ul>
                    <div class="dm-todo-add">
                        <input type="text" id="dm-todo-input" placeholder="输入待办事项...">
                        <button id="dm-todo-add-btn">＋</button>
                    </div>
                </div>
                <div class="dm-card dm-stats-mini">
                    <span>📊 已提取 <strong id="dm-stat-turns">0</strong> 轮</span>
                    <span>👤 已知角色 <strong id="dm-stat-chars">0</strong></span>
                    <span>📦 物品 <strong id="dm-stat-items">0</strong></span>
                </div>
            </div>

            <!-- ========== Tab 2: 聊天记录 ========== -->
            <div class="dm-tab-content" data-tab-content="chatlog">
                <div class="dm-search-bar">
                    <input type="text" id="dm-log-search" placeholder="🔍 搜索摘要...">
                </div>
                <div id="dm-chatlog-list" class="dm-scroll-area">
                    <!-- 动态渲染 -->
                    <div class="dm-empty-state">暂无聊天记录</div>
                </div>
                <div class="dm-compressed-section">
                    <h4>📦 压缩摘要</h4>
                    <div id="dm-compressed-list"></div>
                </div>
            </div>

            <!-- ========== Tab 3: 状态栏 ========== -->
            <div class="dm-tab-content" data-tab-content="statusbar">
                <div class="dm-sub-tab-bar">
                    <button class="dm-sub-tab active" data-subtab="items">🎒 物品</button>
                    <button class="dm-sub-tab" data-subtab="locations">🗺️ 地点</button>
                    <button class="dm-sub-tab" data-subtab="characters">👥 人物</button>
                </div>

                <!-- 物品子面板 -->
                <div class="dm-sub-content active" data-subtab-content="items">
                    <table class="dm-table" id="dm-items-table">
                        <thead>
                            <tr><th>名称</th><th>描述</th><th>持有者</th><th>位置</th><th>操作</th></tr>
                        </thead>
                        <tbody></tbody>
                    </table>
                    <button class="dm-btn dm-btn-sm" id="dm-add-item-btn">＋ 手动添加物品</button>
                </div>

                <!-- 地点子面板 -->
                <div class="dm-sub-content" data-subtab-content="locations">
                    <div id="dm-location-tree" class="dm-tree"></div>
                    <hr>
                    <h4>🗺️ 地图总览</h4>
                    <div id="dm-map-container" class="dm-map-box">
                        <canvas id="dm-map-canvas" width="600" height="400"></canvas>
                    </div>
                </div>

                <!-- 人物子面板 -->
                <div class="dm-sub-content" data-subtab-content="characters">
                    <div id="dm-characters-grid" class="dm-char-grid">
                        <!-- 动态渲染角色卡片 -->
                    </div>
                </div>
            </div>

            <!-- ========== Tab 4: 世界观 ========== -->
            <div class="dm-tab-content" data-tab-content="worldview">
                <div class="dm-sub-tab-bar">
                    <button class="dm-sub-tab active" data-subtab="world">🌐 世界观</button>
                    <button class="dm-sub-tab" data-subtab="userprofile">🧑 User人设</button>
                    <button class="dm-sub-tab" data-subtab="vips">⭐ 重要人物</button>
                    <button class="dm-sub-tab" data-subtab="relations">🔗 关系网</button>
                </div>

                <div class="dm-sub-content active" data-subtab-content="world">
                    <div class="dm-card">
                        <h4>🌐 世界观设定</h4>
                        <textarea id="dm-world-text" class="dm-textarea" placeholder="随着剧情推进自动更新..."></textarea>
                    </div>
                </div>

                <div class="dm-sub-content" data-subtab-content="userprofile">
                    <div class="dm-card">
                        <h4>🧑 User 人设 & 爱好</h4>
                        <textarea id="dm-user-profile-text" class="dm-textarea" placeholder="用户角色的人设和爱好..."></textarea>
                    </div>
                </div>

                <div class="dm-sub-content" data-subtab-content="vips">
                    <div class="dm-card">
                        <h4>⭐ 重要人物跟踪</h4>
                        <div class="dm-vip-add">
                            <input type="text" id="dm-vip-name-input" placeholder="输入角色名...">
                            <button id="dm-vip-add-btn">＋ 添加</button>
                        </div>
                        <div id="dm-vip-list"></div>
                    </div>
                </div>

                <div class="dm-sub-content" data-subtab-content="relations">
                    <div class="dm-card">
                        <h4>🔗 关系网络图</h4>
                        <div id="dm-relation-graph-container" class="dm-graph-box">
                            <canvas id="dm-relation-canvas" width="600" height="500"></canvas>
                        </div>
                        <div id="dm-relation-list" class="dm-rel-list"></div>
                    </div>
                </div>
            </div>

            <!-- ========== Tab 5: 设置 ========== -->
            <div class="dm-tab-content" data-tab-content="settings">
                <div class="dm-settings-scroll">

                    <!-- 基础设置 -->
                    <div class="dm-card">
                        <h4>⚡ 基础设置</h4>
                        <div class="dm-setting-row">
                            <label>提取频率（每N轮）</label>
                            <input type="number" id="dm-extraction-interval" min="1" max="20" value="1">
                        </div>
                        <div class="dm-setting-row">
                            <label>注入记忆到 Prompt</label>
                            <input type="checkbox" id="dm-injection-enabled" checked>
                        </div>
                        <div class="dm-setting-row">
                            <label>注入位置深度</label>
                            <input type="number" id="dm-injection-position" min="0" max="100" value="1">
                        </div>
                    </div>

                    <!-- 提取 API 设置 -->
                    <div class="dm-card">
                        <h4>🤖 提取 API</h4>
                        <div class="dm-setting-row">
                            <label>API 来源</label>
                            <select id="dm-extract-api-source">
                                <option value="current">使用当前聊天 API</option>
                                <option value="custom">自定义 API</option>
                            </select>
                        </div>
                        <div id="dm-extract-custom-fields" class="dm-hidden">
                            <div class="dm-setting-row"><label>API URL</label><input type="text" id="dm-extract-api-url" placeholder="https://api.openai.com/v1/chat/completions"></div>
                            <div class="dm-setting-row"><label>API Key</label><input type="password" id="dm-extract-api-key"></div>
                            <div class="dm-setting-row"><label>模型</label><input type="text" id="dm-extract-model" placeholder="gpt-4o-mini"></div>
                        </div>
                    </div>

                    <!-- 自动摘要 -->
                    <div class="dm-card">
                        <h4>📝 自动摘要</h4>
                        <div class="dm-setting-row">
                            <label>启用自动摘要</label>
                            <input type="checkbox" id="dm-summary-enabled" checked>
                        </div>
                        <div class="dm-setting-row">
                            <label>API 来源</label>
                            <select id="dm-summary-api-source">
                                <option value="current">使用当前聊天 API</option>
                                <option value="custom">自定义 API</option>
                            </select>
                        </div>
                        <div id="dm-summary-custom-fields" class="dm-hidden">
                            <div class="dm-setting-row"><label>API URL</label><input type="text" id="dm-summary-api-url"></div>
                            <div class="dm-setting-row"><label>API Key</label><input type="password" id="dm-summary-api-key"></div>
                            <div class="dm-setting-row"><label>模型</label><input type="text" id="dm-summary-model"></div>
                        </div>
                        <div class="dm-setting-row">
                            <label>压缩阈值（每N条压缩）</label>
                            <input type="number" id="dm-summary-chunk" min="5" max="100" value="20">
                        </div>
                    </div>

                    <!-- 向量记忆 -->
                    <div class="dm-card">
                        <h4>🧲 向量记忆</h4>
                        <div class="dm-setting-row">
                            <label>启用向量检索</label>
                            <input type="checkbox" id="dm-vector-enabled">
                        </div>
                        <div id="dm-vector-fields">
                            <div class="dm-setting-row"><label>Embedding API URL</label><input type="text" id="dm-vector-api-url" placeholder="https://api.openai.com/v1/embeddings"></div>
                            <div class="dm-setting-row"><label>API Key</label><input type="password" id="dm-vector-api-key"></div>
                            <div class="dm-setting-row"><label>模型</label><input type="text" id="dm-vector-model" value="text-embedding-ada-002"></div>
                            <div class="dm-setting-row"><label>Top-K 召回数</label><input type="number" id="dm-vector-topk" min="1" max="20" value="5"></div>
                            <div class="dm-setting-row"><label>自动注入</label><input type="checkbox" id="dm-vector-auto-inject" checked></div>
                        </div>
                    </div>

                    <!-- 提示词模板 -->
                    <div class="dm-card">
                        <h4>📜 提示词模板</h4>
                        <label class="dm-label-sm">提取提示词</label>
                        <textarea id="dm-prompt-extraction" class="dm-textarea dm-textarea-lg"></textarea>
                        <label class="dm-label-sm">摘要提示词</label>
                        <textarea id="dm-prompt-summary" class="dm-textarea dm-textarea-lg"></textarea>
                        <label class="dm-label-sm">注入模板</label>
                        <textarea id="dm-prompt-injection" class="dm-textarea dm-textarea-lg"></textarea>
                        <button class="dm-btn" id="dm-reset-prompts-btn">🔄 恢复默认提示词</button>
                    </div>

                    <!-- 美化设置 -->
                    <div class="dm-card">
                        <h4>🎨 美化设置</h4>
                        <div class="dm-setting-row">
                            <label>主题</label>
                            <select id="dm-theme-select">
                                <option value="default">默认紫</option>
                                <option value="dark">深邃黑</option>
                                <option value="midnight">午夜蓝</option>
                                <option value="sakura">樱花粉</option>
                                <option value="ocean">海洋绿</option>
                            </select>
                        </div>
                        <div class="dm-setting-row">
                            <label>字体大小</label>
                            <input type="range" id="dm-font-size" min="10" max="20" value="14">
                            <span id="dm-font-size-val">14px</span>
                        </div>
                        <div class="dm-setting-row">
                            <label>主题色</label>
                            <input type="color" id="dm-accent-color" value="#7c5cbf">
                        </div>
                        <div class="dm-setting-row">
                            <label>面板透明度</label>
                            <input type="range" id="dm-panel-opacity" min="50" max="100" value="95">
                        </div>
                        <div class="dm-setting-row">
                            <label>开启动画</label>
                            <input type="checkbox" id="dm-enable-animations" checked>
                        </div>
                    </div>

                    <!-- 数据管理 -->
                    <div class="dm-card">
                        <h4>💾 数据管理</h4>
                        <button class="dm-btn" id="dm-export-btn">📤 导出记忆</button>
                        <button class="dm-btn" id="dm-import-btn">📥 导入记忆</button>
                        <button class="dm-btn dm-btn-danger" id="dm-clear-btn">🗑️ 清空当前记忆</button>
                        <input type="file" id="dm-import-file" accept=".json" class="dm-hidden">
                    </div>

                </div>
            </div>

        </div>
    </div>`;
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 7: UI 交互逻辑                     ║
// ╚═══════════════════════════════════════════════════╝

function bindUIEvents() {
    const $ = jQuery;

    // ── 折叠/展开面板 ──
    $("#dm-collapse-btn").on("click", function () {
        $("#dm-body").slideToggle(200);
        $(this).text($("#dm-body").is(":visible") ? "▼" : "▶");
    });

    // ── 启用/禁用 ──
    $("#dm-enabled-toggle").prop("checked", StorageManager.getSettings().enabled);
    $("#dm-enabled-toggle").on("change", function () {
        const s = StorageManager.getSettings();
        s.enabled = $(this).is(":checked");
        StorageManager.saveSettings();
    });

    // ── 主选项卡切换 ──
    $(".dm-tab").on("click", function () {
        const tab = $(this).data("tab");
        $(".dm-tab").removeClass("active");
        $(this).addClass("active");
        $(".dm-tab-content").removeClass("active");
        $(`.dm-tab-content[data-tab-content="${tab}"]`).addClass("active");
        // 切换到状态栏或世界观时刷新内容
        if (tab === "statusbar") refreshStatusBar();
        if (tab === "worldview") refreshWorldView();
        if (tab === "current")   refreshCurrentTab();
        if (tab === "chatlog")   refreshChatLog();
    });

    // ── 子选项卡切换 ──
    $(document).on("click", ".dm-sub-tab", function () {
        const subtab = $(this).data("subtab");
        const parent = $(this).closest(".dm-tab-content");
        parent.find(".dm-sub-tab").removeClass("active");
        $(this).addClass("active");
        parent.find(".dm-sub-content").removeClass("active");
        parent.find(`.dm-sub-content[data-subtab-content="${subtab}"]`).addClass("active");

        if (subtab === "locations") renderMap();
        if (subtab === "relations") renderRelationGraph();
    });

    // ── 待办事项 ──
    $("#dm-todo-add-btn").on("click", addTodoItem);
    $("#dm-todo-input").on("keypress", function (e) {
        if (e.key === "Enter") addTodoItem();
    });

    // ── 设置变更监听（批量绑定） ──
    bindSettingsEvents();

    // ── 数据管理 ──
    $("#dm-export-btn").on("click", () => StorageManager.exportMemory());
    $("#dm-import-btn").on("click", () => $("#dm-import-file").click());
    $("#dm-import-file").on("change", async function () {
        if (this.files[0]) {
            await StorageManager.importMemory(this.files[0]);
            refreshAllTabs();
        }
    });
    $("#dm-clear-btn").on("click", async () => {
        if (confirm("⚠️ 确定清空当前聊天的所有记忆数据？此操作不可撤销！")) {
            await StorageManager.saveMemoryData(createEmptyMemoryData());
            refreshAllTabs();
            log("记忆已清空");
        }
    });

    // ── 搜索 ──
    $("#dm-log-search").on("input", function () {
        const keyword = $(this).val().toLowerCase();
        $(".dm-log-entry").each(function () {
            const text = $(this).text().toLowerCase();
            $(this).toggle(text.includes(keyword));
        });
    });

    // ── 手动添加物品 ──
    $("#dm-add-item-btn").on("click", () => {
        showItemEditModal(null); // null = 新建模式
    });

    // ── 重要人物添加 ──
    $("#dm-vip-add-btn").on("click", () => {
        const name = $("#dm-vip-name-input").val().trim();
        if (!name) return;
        const s = StorageManager.getSettings();
        if (!s.importantCharacters.includes(name)) {
            s.importantCharacters.push(name);
            StorageManager.saveSettings();
        }
        $("#dm-vip-name-input").val("");
        refreshVIPList();
    });

    // ── 提示词重置 ──
    $("#dm-reset-prompts-btn").on("click", () => {
        const s = StorageManager.getSettings();
        s.extractionPrompt = DEFAULT_EXTRACTION_PROMPT;
        s.summaryPrompt    = DEFAULT_SUMMARY_PROMPT;
        s.injectionTemplate = defaultSettings.injectionTemplate;
        StorageManager.saveSettings();
        loadSettingsToUI();
    });
}

/** 绑定设置面板中的各项输入 */
function bindSettingsEvents() {
    const $ = jQuery;

    // 映射：UI 元素 → 设置字段
    const mappings = [
        { sel: "#dm-extraction-interval", key: "extractionInterval", type: "number" },
        { sel: "#dm-injection-enabled",   key: "injectionEnabled",   type: "checkbox" },
        { sel: "#dm-injection-position",  key: "injectionPosition",  type: "number" },
        { sel: "#dm-extract-api-source",  key: "extractionApiSource", type: "select" },
        { sel: "#dm-extract-api-url",     key: "customExtractApiUrl", type: "text" },
        { sel: "#dm-extract-api-key",     key: "customExtractApiKey", type: "text" },
        { sel: "#dm-extract-model",       key: "customExtractModel",  type: "text" },
        { sel: "#dm-summary-enabled",     key: "autoSummaryEnabled",  type: "checkbox" },
        { sel: "#dm-summary-api-source",  key: "summaryApiSource",    type: "select" },
        { sel: "#dm-summary-api-url",     key: "customSummaryApiUrl", type: "text" },
        { sel: "#dm-summary-api-key",     key: "customSummaryApiKey", type: "text" },
        { sel: "#dm-summary-model",       key: "customSummaryModel",  type: "text" },
        { sel: "#dm-summary-chunk",       key: "summaryChunkSize",    type: "number" },
        { sel: "#dm-vector-enabled",      key: "vectorEnabled",       type: "checkbox" },
        { sel: "#dm-vector-api-url",      key: "vectorApiUrl",        type: "text" },
        { sel: "#dm-vector-api-key",      key: "vectorApiKey",        type: "text" },
        { sel: "#dm-vector-model",        key: "vectorModel",         type: "text" },
        { sel: "#dm-vector-topk",         key: "vectorTopK",          type: "number" },
        { sel: "#dm-vector-auto-inject",  key: "vectorAutoInject",    type: "checkbox" },
        { sel: "#dm-theme-select",        key: "theme",               type: "select" },
        { sel: "#dm-font-size",           key: "fontSize",            type: "range" },
        { sel: "#dm-accent-color",        key: "accentColor",         type: "color" },
        { sel: "#dm-panel-opacity",       key: "panelOpacity",        type: "range" },
        { sel: "#dm-enable-animations",   key: "enableAnimations",    type: "checkbox" },
    ];

    for (const m of mappings) {
        $(m.sel).on("change input", function () {
            const s = StorageManager.getSettings();
            if (m.type === "checkbox") {
                s[m.key] = $(this).is(":checked");
            } else if (m.type === "number" || m.type === "range") {
                s[m.key] = parseInt($(this).val(), 10);
            } else {
                s[m.key] = $(this).val();
            }
            StorageManager.saveSettings();

            // 特殊处理
            if (m.key === "theme") applyTheme(s.theme);
            if (m.key === "fontSize") {
                $("#dm-font-size-val").text(s.fontSize + "px");
                applyTheme(s.theme);
            }
            if (m.key === "extractionApiSource") {
                $("#dm-extract-custom-fields").toggleClass("dm-hidden", s.extractionApiSource === "current");
            }
            if (m.key === "summaryApiSource") {
                $("#dm-summary-custom-fields").toggleClass("dm-hidden", s.summaryApiSource === "current");
            }
        });
    }

    // 提示词文本域
    ["#dm-prompt-extraction:extractionPrompt",
     "#dm-prompt-summary:summaryPrompt",
     "#dm-prompt-injection:injectionTemplate"].forEach(pair => {
        const [sel, key] = pair.split(":");
        $(sel).on("blur", function () {
            const s = StorageManager.getSettings();
            s[key] = $(this).val();
            StorageManager.saveSettings();
        });
    });
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 8: 各 Tab 渲染方法                  ║
// ╚═══════════════════════════════════════════════════╝

/** 刷新"当前"选项卡 */
function refreshCurrentTab() {
    const memory = StorageManager.getMemoryData();
    jQuery("#dm-cur-location").text(memory.current.location || "未知");
    jQuery("#dm-cur-time").text(memory.current.time || "未知");
    jQuery("#dm-cur-costume").text(memory.current.costume || "未知");
    jQuery("#dm-stat-turns").text(memory.turnCount);
    jQuery("#dm-stat-chars").text(memory.characters.length);
    jQuery("#dm-stat-items").text(memory.items.length);

    // 待办事项
    const $list = jQuery("#dm-todo-list").empty();
    memory.current.todos.forEach((todo, idx) => {
        $list.append(`
            <li class="dm-todo-item ${todo.done ? 'dm-done' : ''}">
                <input type="checkbox" class="dm-todo-check" data-idx="${idx}" ${todo.done ? "checked" : ""}>
                <span>${todo.text}</span>
                <button class="dm-todo-del" data-idx="${idx}">×</button>
            </li>
        `);
    });
}

/** 刷新"聊天记录"选项卡 */
function refreshChatLog() {
    const memory = StorageManager.getMemoryData();
    const $list = jQuery("#dm-chatlog-list").empty();

    if (memory.chatLogs.length === 0) {
        $list.append('<div class="dm-empty-state">📭 暂无聊天记录</div>');
        return;
    }

    // 倒序显示（最新的在上面）
    [...memory.chatLogs].reverse().forEach(entry => {
        const time = new Date(entry.timestamp).toLocaleString("zh-CN");
        $list.append(`
            <div class="dm-log-entry">
                <div class="dm-log-header">
                    <span class="dm-log-turn">第 ${entry.turn} 轮</span>
                    <span class="dm-log-time">${time}</span>
                </div>
                <div class="dm-log-summary">${entry.summary || "（无摘要）"}</div>
            </div>
        `);
    });

    // 压缩摘要
    const $compressed = jQuery("#dm-compressed-list").empty();
    memory.compressedSummaries.forEach(cs => {
        $compressed.append(`
            <div class="dm-compressed-entry">
                <strong>📦 第 ${cs.turnRange} 轮合并摘要</strong>
                <p>${cs.summary}</p>
            </div>
        `);
    });
}

/** 刷新"状态栏"选项卡 */
function refreshStatusBar() {
    refreshItemsTable();
    refreshLocationTree();
    refreshCharacterGrid();
}

function refreshItemsTable() {
    const memory = StorageManager.getMemoryData();
    const $tbody = jQuery("#dm-items-table tbody").empty();
    memory.items.forEach((item, idx) => {
        $tbody.append(`
            <tr>
                <td>${item.name}</td>
                <td>${item.description}</td>
                <td>${item.holder}</td>
                <td>${item.location}</td>
                <td>
                    <button class="dm-btn-icon dm-edit-item" data-idx="${idx}">✏️</button>
                    <button class="dm-btn-icon dm-del-item" data-idx="${idx}">🗑️</button>
                </td>
            </tr>
        `);
    });
}

function refreshLocationTree() {
    const memory = StorageManager.getMemoryData();
    const $tree  = jQuery("#dm-location-tree").empty();

    // 构建树结构
    const roots = memory.locations.filter(l => !l.parent);
    function renderNode(loc, depth = 0) {
        const indent = "　".repeat(depth);
        const icon = loc.subLocations?.length ? "📂" : "📍";
        $tree.append(`
            <div class="dm-tree-node" style="padding-left: ${depth * 20}px" title="${loc.description}">
                ${icon} <strong>${loc.name}</strong>
                <span class="dm-tree-desc">${loc.description || ""}</span>
            </div>
        `);
        // 递归渲染子地点
        if (loc.subLocations?.length) {
            for (const childName of loc.subLocations) {
                const child = memory.locations.find(l => l.name === childName);
                if (child) renderNode(child, depth + 1);
            }
        }
    }
    if (roots.length === 0 && memory.locations.length > 0) {
        // 如果没有明确的根节点，全部平铺
        memory.locations.forEach(l => renderNode(l, 0));
    } else {
        roots.forEach(r => renderNode(r, 0));
    }

    if (memory.locations.length === 0) {
        $tree.append('<div class="dm-empty-state">📭 暂无地点数据</div>');
    }
}

function refreshCharacterGrid() {
    const memory = StorageManager.getMemoryData();
    const $grid = jQuery("#dm-characters-grid").empty();

    if (memory.characters.length === 0) {
        $grid.append('<div class="dm-empty-state">📭 暂无角色数据</div>');
        return;
    }

    memory.characters.forEach(char => {
        $grid.append(`
            <div class="dm-char-card">
                <div class="dm-char-avatar">${char.gender === "女" ? "👩" : "👨"}</div>
                <div class="dm-char-info">
                    <h5>${char.name}</h5>
                    <div class="dm-char-detail">
                        <span>🏷️ ${char.identity || "未知身份"}</span>
                        <span>📏 ${char.heightWeight || "未知"}</span>
                    </div>
                    <p class="dm-char-desc">
                        <strong>外貌：</strong>${char.appearance || "未知"}<br>
                        <strong>性格：</strong>${char.personality || "未知"}<br>
                        <strong>关系：</strong>${char.relationship || "未知"}
                    </p>
                </div>
            </div>
        `);
    });
}

/** 刷新"世界观"选项卡 */
function refreshWorldView() {
    const memory = StorageManager.getMemoryData();

    jQuery("#dm-world-text").val(memory.worldSetting || "");
    jQuery("#dm-user-profile-text").val(
        (memory.userProfile?.notes || "") +
        (memory.userProfile?.hobbies?.length ? "\n爱好：" + memory.userProfile.hobbies.join("、") : "")
    );

    refreshVIPList();
    refreshRelationList();
}

function refreshVIPList() {
    const settings = StorageManager.getSettings();
    const memory   = StorageManager.getMemoryData();
    const $list    = jQuery("#dm-vip-list").empty();

    settings.importantCharacters.forEach(name => {
        const profile = memory.importantCharProfiles[name] || { notes: "" };
        $list.append(`
            <div class="dm-vip-card">
                <div class="dm-vip-header">
                    <strong>⭐ ${name}</strong>
                    <button class="dm-btn-icon dm-vip-remove" data-name="${name}">×</button>
                </div>
                <textarea class="dm-textarea dm-textarea-sm dm-vip-notes"
                    data-name="${name}" placeholder="${name} 的人设/爱好更新..."
                >${profile.notes || ""}</textarea>
            </div>
        `);
    });
}

function refreshRelationList() {
    const memory = StorageManager.getMemoryData();
    const $list  = jQuery("#dm-relation-list").empty();

    memory.relationships.forEach(rel => {
        $list.append(`
            <div class="dm-rel-entry">
                <span class="dm-rel-from">${rel.char1}</span>
                <span class="dm-rel-arrow">⟷</span>
                <span class="dm-rel-to">${rel.char2}</span>
                <span class="dm-rel-label">${rel.relation}</span>
            </div>
        `);
    });
}

function refreshAllTabs() {
    refreshCurrentTab();
    refreshChatLog();
    refreshStatusBar();
    refreshWorldView();
    loadSettingsToUI();
}

function loadSettingsToUI() {
    const s = StorageManager.getSettings();
    jQuery("#dm-enabled-toggle").prop("checked", s.enabled);
    jQuery("#dm-extraction-interval").val(s.extractionInterval);
    jQuery("#dm-injection-enabled").prop("checked", s.injectionEnabled);
    jQuery("#dm-injection-position").val(s.injectionPosition);
    jQuery("#dm-extract-api-source").val(s.extractionApiSource);
    jQuery("#dm-extract-api-url").val(s.customExtractApiUrl);
    jQuery("#dm-extract-api-key").val(s.customExtractApiKey);
    jQuery("#dm-extract-model").val(s.customExtractModel);
    jQuery("#dm-summary-enabled").prop("checked", s.autoSummaryEnabled);
    jQuery("#dm-summary-api-source").val(s.summaryApiSource);
    jQuery("#dm-summary-chunk").val(s.summaryChunkSize);
    jQuery("#dm-vector-enabled").prop("checked", s.vectorEnabled);
    jQuery("#dm-vector-api-url").val(s.vectorApiUrl);
    jQuery("#dm-vector-api-key").val(s.vectorApiKey);
    jQuery("#dm-vector-model").val(s.vectorModel);
    jQuery("#dm-vector-topk").val(s.vectorTopK);
    jQuery("#dm-vector-auto-inject").prop("checked", s.vectorAutoInject);
    jQuery("#dm-theme-select").val(s.theme);
    jQuery("#dm-font-size").val(s.fontSize);
    jQuery("#dm-font-size-val").text(s.fontSize + "px");
    jQuery("#dm-accent-color").val(s.accentColor);
    jQuery("#dm-panel-opacity").val(Math.round(s.panelOpacity * 100) || 95);
    jQuery("#dm-enable-animations").prop("checked", s.enableAnimations);
    jQuery("#dm-prompt-extraction").val(s.extractionPrompt);
    jQuery("#dm-prompt-summary").val(s.summaryPrompt);
    jQuery("#dm-prompt-injection").val(s.injectionTemplate);

    // 切换自定义 API 字段可见性
    jQuery("#dm-extract-custom-fields").toggleClass("dm-hidden", s.extractionApiSource === "current");
    jQuery("#dm-summary-custom-fields").toggleClass("dm-hidden", s.summaryApiSource === "current");

    applyTheme(s.theme);
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 9: 地图 & 关系网 可视化             ║
// ╚═══════════════════════════════════════════════════╝

/** 渲染地图（Canvas） */
function renderMap() {
    const canvas = document.getElementById("dm-map-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const memory = StorageManager.getMemoryData();

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (memory.locations.length === 0) {
        ctx.fillStyle = "#888";
        ctx.font = "14px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("暂无地点数据", canvas.width / 2, canvas.height / 2);
        return;
    }

    // 简易力导向布局
    const nodes = memory.locations.map((loc, i) => ({
        ...loc,
        x: canvas.width / 2 + Math.cos(i * 2.4) * (100 + i * 30),
        y: canvas.height / 2 + Math.sin(i * 2.4) * (80 + i * 25),
        radius: loc.subLocations?.length ? 30 : 20,
    }));

    // 画连线 (parent → child)
    ctx.strokeStyle = "#555";
    ctx.lineWidth = 1.5;
    for (const node of nodes) {
        if (node.parent) {
            const parentNode = nodes.find(n => n.name === node.parent);
            if (parentNode) {
                ctx.beginPath();
                ctx.moveTo(parentNode.x, parentNode.y);
                ctx.lineTo(node.x, node.y);
                ctx.stroke();
            }
        }
    }

    // 画节点
    for (const node of nodes) {
        const isRoot = !node.parent;
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
        ctx.fillStyle = isRoot ? "#7c5cbf" : "#4a90d9";
        ctx.fill();
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.fillStyle = "#fff";
        ctx.font = `${isRoot ? 12 : 10}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(node.name, node.x, node.y);
    }
}

/** 渲染关系网（Canvas, 以 user 为中心） */
function renderRelationGraph() {
    const canvas = document.getElementById("dm-relation-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const memory = StorageManager.getMemoryData();

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const rels = memory.relationships;
    if (rels.length === 0) {
        ctx.fillStyle = "#888";
        ctx.font = "14px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("暂无关系数据", canvas.width / 2, canvas.height / 2);
        return;
    }

    // 收集所有角色
    const charSet = new Set();
    charSet.add("{{user}}");
    rels.forEach(r => { charSet.add(r.char1); charSet.add(r.char2); });
    const chars = Array.from(charSet);

    // 布局：user 在中心，其他角色环绕
    const centerX = canvas.width / 2;
    const centerY = canvas.height / 2;
    const nodePositions = {};

    const userKey = chars.find(c => c.toLowerCase().includes("user")) || chars[0];
    nodePositions[userKey] = { x: centerX, y: centerY };

    const others = chars.filter(c => c !== userKey);
    others.forEach((c, i) => {
        const angle = (i / others.length) * Math.PI * 2 - Math.PI / 2;
        const radius = 150;
        nodePositions[c] = {
            x: centerX + Math.cos(angle) * radius,
            y: centerY + Math.sin(angle) * radius,
        };
    });

    // 画关系线
    for (const rel of rels) {
        const p1 = nodePositions[rel.char1];
        const p2 = nodePositions[rel.char2];
        if (!p1 || !p2) continue;

        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.strokeStyle = "#666";
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // 关系标签
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        ctx.fillStyle = "#aaa";
        ctx.font = "10px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(rel.relation, midX, midY - 5);
    }

    // 画节点
    for (const [name, pos] of Object.entries(nodePositions)) {
        const isUser = name === userKey;
        const r = isUser ? 28 : 22;

        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
        ctx.fillStyle = isUser ? "#e74c3c" : "#3498db";
        ctx.fill();
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.fillStyle = "#fff";
        ctx.font = `${isUser ? 12 : 10}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const displayName = name.replace("{{user}}", "User");
        ctx.fillText(displayName, pos.x, pos.y);
    }
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 10: 主题系统                       ║
// ╚═══════════════════════════════════════════════════╝

const THEMES = {
    default:  { bg: "#2b2b3d", card: "#353548", text: "#e0e0e0", accent: "#7c5cbf", border: "#4a4a60" },
    dark:     { bg: "#1a1a1a", card: "#242424", text: "#cccccc", accent: "#6a6aff", border: "#333333" },
    midnight: { bg: "#0d1b2a", card: "#1b2838", text: "#c0d0e0", accent: "#4da6ff", border: "#2a3f55" },
    sakura:   { bg: "#2d1f2f", card: "#3a2a3c", text: "#f0d0e0", accent: "#ff7eb3", border: "#4a3a4c" },
    ocean:    { bg: "#1a2f2f", card: "#243838", text: "#c0e8e0", accent: "#3dd9b5", border: "#2a4a4a" },
};

function applyTheme(themeName) {
    const t = THEMES[themeName] || THEMES.default;
    const s = StorageManager.getSettings();
    const root = document.getElementById("dm-extension-block");
    if (!root) return;

    root.style.setProperty("--dm-bg",      t.bg);
    root.style.setProperty("--dm-card",    t.card);
    root.style.setProperty("--dm-text",    t.text);
    root.style.setProperty("--dm-accent",  s.accentColor || t.accent);
    root.style.setProperty("--dm-border",  t.border);
    root.style.setProperty("--dm-font-size", (s.fontSize || 14) + "px");
    root.style.setProperty("--dm-opacity", (s.panelOpacity || 95) / 100);

    root.classList.toggle("dm-no-animations", !s.enableAnimations);
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 11: 辅助方法                       ║
// ╚═══════════════════════════════════════════════════╝

function _uuid() {
    return crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function addTodoItem() {
    const text = jQuery("#dm-todo-input").val().trim();
    if (!text) return;
    const memory = StorageManager.getMemoryData();
    memory.current.todos.push({ id: _uuid(), text, done: false });
    StorageManager.saveMemoryData(memory);
    jQuery("#dm-todo-input").val("");
    refreshCurrentTab();
}

function showItemEditModal(idx) {
    // TODO: 弹出编辑物品的模态框
    const name = prompt("物品名称：");
    if (!name) return;
    const desc = prompt("物品描述：") || "";
    const holder = prompt("持有者：") || "";
    const loc = prompt("位置：") || "";

    const memory = StorageManager.getMemoryData();
    memory.items.push({ id: _uuid(), name, description: desc, holder, location: loc });
    StorageManager.saveMemoryData(memory);
    refreshItemsTable();
}

```javascript
// ╔═══════════════════════════════════════════════════╗
// ║          补充: 模态框 & Toast 通知                   ║
// ╚═══════════════════════════════════════════════════╝

/** 物品编辑模态框（替换之前的 prompt 方案） */
function showItemEditModal(idx) {
    const memory = StorageManager.getMemoryData();
    const isEdit = idx !== null && idx !== undefined;
    const item   = isEdit ? memory.items[idx] : { name: "", description: "", holder: "", location: "" };

    const $overlay = jQuery(`
        <div class="dm-modal-overlay">
            <div class="dm-modal">
                <h3>${isEdit ? "✏️ 编辑物品" : "➕ 添加物品"}</h3>
                <div class="dm-modal-field">
                    <label>物品名称</label>
                    <input type="text" id="dm-modal-item-name" value="${_escHtml(item.name)}">
                </div>
                <div class="dm-modal-field">
                    <label>物品描述</label>
                    <textarea id="dm-modal-item-desc">${_escHtml(item.description)}</textarea>
                </div>
                <div class="dm-modal-field">
                    <label>持有者</label>
                    <input type="text" id="dm-modal-item-holder" value="${_escHtml(item.holder)}">
                </div>


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 12: 事件系统（核心调度）              ║
// ╚═══════════════════════════════════════════════════╝

/** AI 回复消息后触发 */
async function onMessageReceived(messageIndex) {
    const settings = StorageManager.getSettings();
    if (!settings.enabled) return;

    const ctx = getContext();
    const chat = ctx.chat;
    if (!chat || chat.length < 2) return;

    // 获取最新一轮对话
    const aiMsg   = chat[chat.length - 1];
    const userMsg = chat[chat.length - 2];

    if (!aiMsg || !userMsg || aiMsg.is_user || !userMsg.is_user) return;

    const memory = StorageManager.getMemoryData();
    memory.turnCount = (memory.turnCount || 0);

    // 检查是否到达提取间隔
    const turnsSinceLast = memory.turnCount - (memory.lastExtractionTurn || 0);
    if (turnsSinceLast + 1 < settings.extractionInterval) {
        memory.turnCount++;
        await StorageManager.saveMemoryData(memory);
        return;
    }

    log(`开始第 ${memory.turnCount + 1} 轮记忆提取...`);

    try {
        // 1. 提取记忆
        await MemoryExtractor.extract(userMsg.mes, aiMsg.mes);

        // 2. 更新最后提取轮次
        const updatedMemory = StorageManager.getMemoryData();
        updatedMemory.lastExtractionTurn = updatedMemory.turnCount;
        await StorageManager.saveMemoryData(updatedMemory);

        // 3. 尝试压缩旧日志
        await Summarizer.compressOldLogs();

        // 4. 存入向量库
        if (settings.vectorEnabled) {
            const summary = updatedMemory.chatLogs[updatedMemory.chatLogs.length - 1]?.summary;
            if (summary) {
                await VectorEngine.addMemory(summary, { turn: updatedMemory.turnCount });
            }
        }

        // 5. 注入记忆到 Prompt（为下一轮准备）
        await MemoryInjector.inject();

        // 6. 刷新 UI
        refreshAllTabs();

        log("记忆提取完成 ✓");
    } catch (err) {
        warn("记忆提取流程出错:", err);
    }
}

/** 聊天切换时 */
function onChatChanged() {
    log("聊天已切换，刷新记忆面板");
    setTimeout(() => {
        refreshAllTabs();
        // 注入已有记忆
        MemoryInjector.inject().catch(e => warn("注入失败:", e));
    }, 500);
}


// ╔═══════════════════════════════════════════════════╗
// ║          SECTION 13: 初始化                         ║
// ╚═══════════════════════════════════════════════════╝

jQuery(async () => {
    log("正在初始化...");

    // 初始化设置
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
        saveSettingsDebounced();
    }
    // 合并新版本可能新增的设置字段
    const currentSettings = extension_settings[MODULE_NAME];
    for (const [key, val] of Object.entries(defaultSettings)) {
        if (!(key in currentSettings)) {
            currentSettings[key] = val;
        }
    }

    // 注入主面板 HTML
    jQuery("#extensions_settings2").append(buildMainHTML());

    // 绑定 UI 事件
    bindUIEvents();

    // 动态事件委托（待办事项勾选/删除 等）
    jQuery(document).on("change", ".dm-todo-check", async function () {
        const idx = jQuery(this).data("idx");
        const memory = StorageManager.getMemoryData();
        if (memory.current.todos[idx]) {
            memory.current.todos[idx].done = jQuery(this).is(":checked");
            await StorageManager.saveMemoryData(memory);
            refreshCurrentTab();
        }
    });
    jQuery(document).on("click", ".dm-todo-del", async function () {
        const idx = jQuery(this).data("idx");
        const memory = StorageManager.getMemoryData();
        memory.current.todos.splice(idx, 1);
        await StorageManager.saveMemoryData(memory);
        refreshCurrentTab();
    });
    jQuery(document).on("click", ".dm-del-item", async function () {
        const idx = jQuery(this).data("idx");
        const memory = StorageManager.getMemoryData();
        memory.items.splice(idx, 1);
        await StorageManager.saveMemoryData(memory);
        refreshItemsTable();
    });
    jQuery(document).on("click", ".dm-vip-remove", async function () {
        const name = jQuery(this).data("name");
        const s = StorageManager.getSettings();
        s.importantCharacters = s.importantCharacters.filter(n => n !== name);
        StorageManager.saveSettings();
        refreshVIPList();
    });

    // "当前"Tab 的 contenteditable 手动修改
    jQuery(document).on("blur", "#dm-cur-location, #dm-cur-time, #dm-cur-costume", async function () {
        const memory = StorageManager.getMemoryData();
        const id = jQuery(this).attr("id");
        const val = jQuery(this).text().trim();
        if (id === "dm-cur-location") memory.current.location = val;
        if (id === "dm-cur-time")     memory.current.time     = val;
        if (id === "dm-cur-costume")  memory.current.costume  = val;
        await StorageManager.saveMemoryData(memory);
    });

    // 加载设置到 UI
    loadSettingsToUI();

    // 注册酒馆事件
    eventSource.on(event_types.MESSAGE_RECEIVED,  onMessageReceived);
    eventSource.on(event_types.CHAT_CHANGED,      onChatChanged);

    // 初始刷新
    refreshAllTabs();

    log("初始化完成 ✓");
});
