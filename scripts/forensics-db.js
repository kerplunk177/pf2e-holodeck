// scripts/forensics-db.js

const PACK_NAME = "pf2e-holodeck-archives";
const PACK_ID = `world.${PACK_NAME}`;

window.ForensicsDB = {
    _cache: { combatHistory: {}, explorationHistory: {} },
    _docIds: { combatHistory: {}, explorationHistory: {} },
    _loaded: false,
    _suppressInvalidation: false,

    async ensurePack() {
        let pack = game.packs.get(PACK_ID);
        if (!pack && game.user.isGM) {
            try {
                const CompendiumCls = foundry.documents?.collections?.CompendiumCollection || CompendiumCollection;
                pack = await CompendiumCls.createCompendium({
                    label: "PF2e Holodeck Archives",
                    name: PACK_NAME,
                    type: "JournalEntry"
                });
                await pack.configure({
                    ownership: { PLAYER: "OBSERVER", TRUSTED: "OBSERVER", ASSISTANT: "OWNER" },
                    private: false
                });
            } catch (err) {
                console.error("PF2e Holodeck | Failed to create or configure archive compendium:", err);
                return null;
            }
        }
        return pack;
    },

    _getMatrixJournal() {
        const matrixId = game.settings.get("pf2e-holodeck", "matrixId");
        return matrixId ? game.journal.get(matrixId) : null;
    },

    async _ensureMatrixJournal() {
        let matrix = this._getMatrixJournal();
        if (!matrix && game.user.isGM) {
            matrix = await JournalEntry.create({
                name: "Holodeck Simulation Matrix (DO NOT DELETE)",
                ownership: { default: 0 },
                flags: { "pf2e-holodeck": { simulations: {} } }
            });
            if (matrix) await game.settings.set("pf2e-holodeck", "matrixId", matrix.id);
        }
        return matrix;
    },

    async init() {
        if (game.user.isGM) {
            await this.ensurePack();
            await this.migrateLegacySettings();
        }
    },

    async loadPackCache(force = false) {
        if (this._loaded && !force) return;
        this._cache = { combatHistory: {}, explorationHistory: {} };
        this._docIds = { combatHistory: {}, explorationHistory: {} };

        const pack = game.packs.get(PACK_ID);
        if (!pack) {
            this._cache.combatHistory = foundry.utils.deepClone(game.settings.get("pf2e-holodeck", "combatHistory") || {});
            this._cache.explorationHistory = foundry.utils.deepClone(game.settings.get("pf2e-holodeck", "explorationHistory") || {});
            this._loaded = true;
            return;
        }

        const docs = await pack.getDocuments();
        const buckets = { combatHistory: [], explorationHistory: [] };

        for (const doc of docs) {
            const flag = doc.flags?.["pf2e-holodeck"];
            if (!flag || !flag.dbName || !flag.ledger) continue;
            if (!buckets[flag.dbName]) continue;
            buckets[flag.dbName].push({
                id: doc.id,
                encName: flag.encName || doc.name,
                savedAt: flag.savedAt || flag.ledger.startTime || 0,
                ledger: flag.ledger
            });
        }

        for (const dbName of ["combatHistory", "explorationHistory"]) {
            buckets[dbName].sort((a, b) => a.savedAt - b.savedAt);
            for (const item of buckets[dbName]) {
                this._cache[dbName][item.encName] = foundry.utils.deepClone(item.ledger);
                this._docIds[dbName][item.encName] = item.id;
            }
        }
        this._loaded = true;
    },

    async migrateLegacySettings() {
        if (!game.user.isGM) return;
        const legacyCombat = game.settings.get("pf2e-holodeck", "combatHistory") || {};
        const legacyExplore = game.settings.get("pf2e-holodeck", "explorationHistory") || {};
        const legacySim = game.settings.get("pf2e-holodeck", "holodeckHistory") || {};

        const combatEntries = Object.entries(legacyCombat);
        const exploreEntries = Object.entries(legacyExplore);
        const simEntries = Object.entries(legacySim);
        if (combatEntries.length === 0 && exploreEntries.length === 0 && simEntries.length === 0) return;

        console.log(`PF2e Holodeck | Migrating ${combatEntries.length + exploreEntries.length + simEntries.length} legacy archives out of world settings...`);

        let migrated = 0;
        let combatOk = true;
        let exploreOk = true;

        if (combatEntries.length > 0 || exploreEntries.length > 0) {
            const pack = await this.ensurePack();
            if (!pack) {
                ui.notifications.error("Combat Forensics | Archive compendium unavailable; legacy logs left untouched in world settings.");
                combatOk = false;
                exploreOk = false;
            } else {
                await this.loadPackCache(true);
                const toCreate = [];

                const queueBatch = (dbName, entries) => {
                    for (const [encName, ledger] of entries) {
                        const cleanLedger = JSON.parse(JSON.stringify(ledger));
                        const savedAt = cleanLedger.startTime || Date.now();
                        if (this._docIds[dbName]?.[encName]) continue;
                        toCreate.push({
                            name: encName,
                            flags: {
                                "pf2e-holodeck": { dbName, encName, savedAt, ledger: cleanLedger }
                            }
                        });
                    }
                };

                queueBatch("combatHistory", combatEntries);
                queueBatch("explorationHistory", exploreEntries);

                if (toCreate.length > 0) {
                    this._suppressInvalidation = true;
                    try {
                        const createdDocs = await JournalEntry.createDocuments(toCreate, { pack: pack.collection });
                        for (const doc of createdDocs) {
                            const f = doc.flags?.["pf2e-holodeck"];
                            if (f?.dbName && f?.encName) {
                                this._cache[f.dbName][f.encName] = foundry.utils.deepClone(f.ledger);
                                this._docIds[f.dbName][f.encName] = doc.id;
                            }
                        }
                        migrated += createdDocs.length;
                    } catch (err) {
                        console.error("PF2e Holodeck | Batch migration failed; legacy settings preserved:", err);
                        combatOk = false;
                        exploreOk = false;
                    } finally {
                        this._suppressInvalidation = false;
                    }
                }
            }
        }

        let simOk = false;
        if (simEntries.length > 0) {
            const matrix = await this._ensureMatrixJournal();
            if (matrix) {
                const existingSims = foundry.utils.deepClone(matrix.getFlag("pf2e-holodeck", "holodeckHistory") || {});
                for (const [encName, ledger] of simEntries) {
                    existingSims[encName] = JSON.parse(JSON.stringify(ledger));
                    migrated++;
                }
                await matrix.update({ "flags.pf2e-holodeck.holodeckHistory": existingSims }, { diff: false, recursive: false });
                simOk = true;
            }
        }

        if (combatEntries.length > 0 && combatOk) await game.settings.set("pf2e-holodeck", "combatHistory", {});
        if (exploreEntries.length > 0 && exploreOk) await game.settings.set("pf2e-holodeck", "explorationHistory", {});
        if (simEntries.length > 0 && simOk) await game.settings.set("pf2e-holodeck", "holodeckHistory", {});

        if (migrated > 0) {
            ui.notifications.info(`Combat Forensics | Migrated ${migrated} archive(s) out of world settings for faster logins.`);
        }
    },

    async getDb(dbName) {
        if (dbName === "holodeckHistory") {
            if (!game.user.isGM) return {};
            const matrix = this._getMatrixJournal();
            const fromMatrix = matrix ? (matrix.getFlag("pf2e-holodeck", "holodeckHistory") || {}) : {};
            const fromLegacy = game.settings.get("pf2e-holodeck", "holodeckHistory") || {};
            return foundry.utils.deepClone({ ...fromLegacy, ...fromMatrix });
        }
        await this.loadPackCache();
        return foundry.utils.deepClone(this._cache[dbName] || {});
    },

    async findEncounter(encName) {
        const hDb = await this.getDb("combatHistory");
        if (hDb[encName]) return { ledger: hDb[encName], dbName: "combatHistory" };
        const eDb = await this.getDb("explorationHistory");
        if (eDb[encName]) return { ledger: eDb[encName], dbName: "explorationHistory" };
        if (game.user.isGM) {
            const sDb = await this.getDb("holodeckHistory");
            if (sDb[encName]) return { ledger: sDb[encName], dbName: "holodeckHistory" };
        }
        return { ledger: null, dbName: null };
    },

    async saveEncounter(dbName, encName, ledger) {
        const cleanLedger = JSON.parse(JSON.stringify(ledger));
        const savedAt = cleanLedger.startTime || Date.now();

        if (dbName === "holodeckHistory") {
            const matrix = this._getMatrixJournal();
            if (!matrix) {
                const legacy = foundry.utils.deepClone(game.settings.get("pf2e-holodeck", "holodeckHistory") || {});
                legacy[encName] = cleanLedger;
                await game.settings.set("pf2e-holodeck", "holodeckHistory", legacy);
                return;
            }
            const existing = foundry.utils.deepClone(matrix.getFlag("pf2e-holodeck", "holodeckHistory") || {});
            existing[encName] = cleanLedger;
            await matrix.update({ "flags.pf2e-holodeck.holodeckHistory": existing }, { diff: false, recursive: false });
            return;
        }

        const pack = await this.ensurePack();
        if (!pack) return;
        await this.loadPackCache();

        this._suppressInvalidation = true;
        try {
            const existingId = this._docIds[dbName]?.[encName];
            if (existingId) {
                const doc = await pack.getDocument(existingId);
                if (doc) {
                    await doc.update({
                        "flags.pf2e-holodeck.ledger": cleanLedger,
                        "flags.pf2e-holodeck.savedAt": savedAt
                    }, { diff: false, recursive: false });
                    this._cache[dbName][encName] = cleanLedger;
                    return;
                }
            }

            const created = await JournalEntry.create({
                name: encName,
                flags: {
                    "pf2e-holodeck": {
                        dbName,
                        encName,
                        savedAt,
                        ledger: cleanLedger
                    }
                }
            }, { pack: pack.collection });

            if (created) {
                this._cache[dbName][encName] = cleanLedger;
                this._docIds[dbName][encName] = created.id;
            }
        } finally {
            this._suppressInvalidation = false;
        }
    },

    async deleteEncounter(dbName, encName) {
        if (dbName === "holodeckHistory") {
            const matrix = this._getMatrixJournal();
            if (matrix) {
                const existing = foundry.utils.deepClone(matrix.getFlag("pf2e-holodeck", "holodeckHistory") || {});
                delete existing[encName];
                await matrix.update({ "flags.pf2e-holodeck.holodeckHistory": existing }, { diff: false, recursive: false });
            }
            return;
        }

        const pack = game.packs.get(PACK_ID);
        if (!pack) return;
        await this.loadPackCache();

        const existingId = this._docIds[dbName]?.[encName];
        if (existingId) {
            const doc = await pack.getDocument(existingId);
            if (doc) await doc.delete();
        }
        if (this._cache[dbName]) delete this._cache[dbName][encName];
        if (this._docIds[dbName]) delete this._docIds[dbName][encName];
    },

    async clearAll() {
        if (!game.user.isGM) return;
        const pack = game.packs.get(PACK_ID);
        if (pack) {
            const docs = await pack.getDocuments();
            const ids = docs.map(d => d.id);
            if (ids.length > 0) await JournalEntry.deleteDocuments(ids, { pack: pack.collection });
        }
        const matrix = this._getMatrixJournal();
        if (matrix) {
            await matrix.update({ "flags.pf2e-holodeck.holodeckHistory": {} }, { diff: false, recursive: false });
        }
        await game.settings.set("pf2e-holodeck", "combatHistory", {});
        await game.settings.set("pf2e-holodeck", "holodeckHistory", {});
        await game.settings.set("pf2e-holodeck", "explorationHistory", {});
        this._cache = { combatHistory: {}, explorationHistory: {} };
        this._docIds = { combatHistory: {}, explorationHistory: {} };
        this._loaded = true;
    },

    async compactArchives() {
        if (!game.user.isGM) return;
        const stripHtml = (str) => {
            if (!str || typeof str !== "string") return str;
            return str
                .replace(/<br\s*\/?>/gi, " | ")
                .replace(/<\/div>/gi, " ")
                .replace(/<[^>]+>/g, "")
                .replace(/\s+/g, " ")
                .trim();
        };

        let bytesBefore = 0;
        let bytesAfter = 0;
        let compactedCount = 0;

        for (const dbName of ["combatHistory", "explorationHistory", "holodeckHistory"]) {
            const db = await this.getDb(dbName);
            for (const [encName, ledger] of Object.entries(db)) {
                const beforeLen = JSON.stringify(ledger).length;
                bytesBefore += beforeLen;

                const logs = Array.isArray(ledger.masterLog) ? ledger.masterLog : Object.values(ledger.masterLog || {});
                logs.forEach(l => {
                    if (l.detail) l.detail = stripHtml(l.detail);
                });
                Object.values(ledger.actors || {}).forEach(a => {
                    const hist = Array.isArray(a.history) ? a.history : Object.values(a.history || {});
                    hist.forEach(h => {
                        if (h.detail) h.detail = stripHtml(h.detail);
                    });
                });

                const afterLen = JSON.stringify(ledger).length;
                bytesAfter += afterLen;

                if (afterLen < beforeLen) {
                    await this.saveEncounter(dbName, encName, ledger);
                    compactedCount++;
                }
            }
        }

        const savedKb = ((bytesBefore - bytesAfter) / 1024).toFixed(1);
        ui.notifications.info(`Combat Forensics | Compacted ${compactedCount} archive(s), reclaiming ${savedKb} KB.`);
    }
};

// Keep player & GM caches fresh whenever compendium archive docs change externally
for (const hookName of ["createJournalEntry", "updateJournalEntry", "deleteJournalEntry"]) {
    Hooks.on(hookName, (doc) => {
        if (doc?.pack === PACK_ID && !window.ForensicsDB._suppressInvalidation) {
            window.ForensicsDB._loaded = false;
        }
    });
}

window.ForensicsAnalytics = {
    DEGREE_LABELS: ["Crit Fail", "Failure", "Success", "Crit Success"],

    MANEUVER_SLUGS: {
        "action:demoralize": "Demoralize",
        "action:trip": "Trip",
        "action:grapple": "Grapple",
        "action:shove": "Shove",
        "action:disarm": "Disarm",
        "action:reposition": "Reposition",
        "action:feint": "Feint",
        "action:bon-mot": "Bon Mot",
        "action:recall-knowledge": "Recall Knowledge",
        "action:tumble-through": "Tumble Through",
        "action:battle-medicine": "Battle Medicine",
        "action:aid": "Aid",
        "action:create-a-diversion": "Create a Diversion",
        "action:dirty-trick": "Dirty Trick"
    },

    STRIKE_REACTION_SLUGS: [
        "reactive-strike", "attack-of-opportunity", "stand-still",
        "opportune-backstab", "opportune-riposte", "retributive-strike",
        "implement-interruption", "snap-shot", "no-escape", "not-so-fast"
    ],

    EXTRA_REACTION_SLUGS: [
        "tactical-reflexes", "combat-reflexes", "quick-shield-block",
        "divine-reflexes", "reflexive-shield", "improved-opportune-riposte",
        "tactical-cadence"
    ],

    EXPLICIT_REACTION_SLUGS: [
        "action:reactive-strike", "action:attack-of-opportunity", "action:shield-block",
        "action:nimble-dodge", "action:retributive-strike", "action:opportune-backstab",
        "action:stand-still", "action:opportune-riposte", "action:intercept-attack",
        "action:glimpse-of-redemption", "action:liberating-step", "action:implement-interruption"
    ],

    ensureTelemetry(actorStats) {
        if (!actorStats) return null;
        if (!actorStats.telemetry) {
            actorStats.telemetry = {
                nearMisses: 0,
                nearCrits: 0,
                maneuvers: {},
                attacksVsOffGuard: 0,
                attacksTotalTracked: 0,
                flankingAttacks: 0,
                distanceSum: 0,
                distanceCount: 0,
                maxDistance: 0,
                flatChecks: 0,
                flatChecksPassed: 0,
                savesByType: {
                    fortitude: { total: 0, resisted: 0 },
                    reflex: { total: 0, resisted: 0 },
                    will: { total: 0, resisted: 0 }
                },
                weaknessDmg: 0,
                weaknessTriggers: 0,
                immunityBlocks: 0,
                timesDowned: 0,
                recoveryChecks: 0,
                recoveryPassed: 0,
                spellsByRank: {},
                focusSpent: 0,
                consumablesUsed: 0,
                reactions: 0,
                inferredReactions: 0,
                arbitrationFlags: 0
            };
        }
        return actorStats.telemetry;
    },

    mergeTelemetry(targetActor, srcTel) {
        if (!srcTel) return;
        const dst = this.ensureTelemetry(targetActor);
        const numKeys = [
            "nearMisses", "nearCrits", "attacksVsOffGuard", "attacksTotalTracked",
            "flankingAttacks", "distanceSum", "distanceCount", "flatChecks",
            "flatChecksPassed", "weaknessDmg", "weaknessTriggers", "immunityBlocks",
            "timesDowned", "recoveryChecks", "recoveryPassed", "focusSpent",
            "consumablesUsed", "reactions", "inferredReactions", "arbitrationFlags"
        ];
        numKeys.forEach(k => dst[k] = (dst[k] || 0) + (srcTel[k] || 0));
        if ((srcTel.maxDistance || 0) > (dst.maxDistance || 0)) dst.maxDistance = srcTel.maxDistance;

        if (srcTel.maneuvers) {
            for (const [mName, mData] of Object.entries(srcTel.maneuvers)) {
                if (!dst.maneuvers[mName]) dst.maneuvers[mName] = { total: 0, succ: 0, crit: 0 };
                dst.maneuvers[mName].total += (mData.total || 0);
                dst.maneuvers[mName].succ += (mData.succ || 0);
                dst.maneuvers[mName].crit += (mData.crit || 0);
            }
        }
        if (srcTel.savesByType) {
            for (const sType of ["fortitude", "reflex", "will"]) {
                if (srcTel.savesByType[sType]) {
                    dst.savesByType[sType].total += (srcTel.savesByType[sType].total || 0);
                    dst.savesByType[sType].resisted += (srcTel.savesByType[sType].resisted || 0);
                }
            }
        }
        if (srcTel.spellsByRank) {
            for (const [rank, count] of Object.entries(srcTel.spellsByRank)) {
                dst.spellsByRank[rank] = (dst.spellsByRank[rank] || 0) + (count || 0);
            }
        }
    },

    inspectActorReactions(actorDoc) {
        const result = {
            hasStrikeReaction: false,
            strikeReactionName: null,
            maxReactions: 1,
            extraFeats: []
        };
        if (!actorDoc || !actorDoc.items) return result;

        for (const item of actorDoc.items) {
            const slug = (item.slug || item.system?.slug || "").toLowerCase();
            const name = item.name || "";
            const lowerName = name.toLowerCase();
            const isReactionItem = item.system?.actionType?.value === "reaction";

            if (slug === "boundless-reprisals" || lowerName.includes("boundless reprisals")) {
                result.maxReactions = 99;
                result.extraFeats.push(name);
            } else if (this.EXTRA_REACTION_SLUGS.includes(slug) || /tactical reflexes|combat reflexes|quick shield block|divine reflexes/i.test(lowerName)) {
                if (result.maxReactions < 99) result.maxReactions += 1;
                result.extraFeats.push(name);
            }

            if (this.STRIKE_REACTION_SLUGS.includes(slug) ||
                (isReactionItem && /(?:reactive strike|attack of opportunity|retributive strike|opportune|riposte|stand still|interruption|not so fast)/i.test(lowerName))) {
                result.hasStrikeReaction = true;
                if (!result.strikeReactionName) result.strikeReactionName = name;
            }
        }
        return result;
    },

    evaluateRollTelemetry({ actorStats, msgActor, context, systemFlags, fullText, messageItem, isAttack, isSave, isSkill, isFlatCheck, isRecoveryCheck, d20Val, totalVal, isCrit, isSucc, isOffTurn, reactionsThisCycle }) {
        const tel = this.ensureTelemetry(actorStats);
        const options = Array.isArray(context?.options) ? context.options : [];
        const domains = Array.isArray(context?.domains) ? context.domains : [];
        const lowerText = (fullText || "").toLowerCase();
        const tags = [];
        const extraLines = [];
        let arbitrationFlag = null;
        let reactionTriggered = false;

        // 1. Heartbreak Meter (Missed by 1 / Missed Crit by 1)
        const dcVal = parseInt(context?.dc?.value);
        if (!isNaN(dcVal) && (isAttack || isSave || isSkill)) {
            if (totalVal === dcVal - 1 && !isSucc && !isCrit) {
                tel.nearMisses++;
                tags.push("Missed by 1");
                extraLines.push(`<span style="color:#ff8866; font-weight:bold;">💔 Heartbreaker: Missed DC ${dcVal} by 1</span>`);
            } else if (totalVal === dcVal + 9 && isSucc && !isCrit) {
                tel.nearCrits++;
                tags.push("Crit Missed by 1");
                extraLines.push(`<span style="color:#ffcc66; font-weight:bold;">💔 Heartbreaker: Missed Crit by 1</span>`);
            }
        }

        // 2. Combat Skill Actions & Maneuvers
        if (isSkill) {
            for (const [slug, label] of Object.entries(this.MANEUVER_SLUGS)) {
                if (options.includes(slug) || lowerText.includes(label.toLowerCase())) {
                    if (!tel.maneuvers[label]) tel.maneuvers[label] = { total: 0, succ: 0, crit: 0 };
                    tel.maneuvers[label].total++;
                    if (isCrit) {
                        tel.maneuvers[label].succ++;
                        tel.maneuvers[label].crit++;
                    } else if (isSucc) {
                        tel.maneuvers[label].succ++;
                    }
                    break;
                }
            }
        }

        // 3. Flat Checks & Recovery Checks
        if (isRecoveryCheck) {
            tel.recoveryChecks++;
            if (isSucc || isCrit) tel.recoveryPassed++;
        } else if (isFlatCheck) {
            tel.flatChecks++;
            if (isSucc || isCrit) tel.flatChecksPassed++;
        }

        // 4. Positioning, Off-Guard Exploitation, Flanking & Range
        if (isAttack) {
            tel.attacksTotalTracked++;
            if (options.includes("target:condition:off-guard") || options.includes("target:condition:flat-footed")) {
                tel.attacksVsOffGuard++;
            }
            if (options.includes("self:flanking") || options.includes("flanking")) {
                tel.flankingAttacks++;
            }
            const distOpt = options.find(o => /^target:distance:\d+$/.test(o));
            if (distOpt) {
                const dist = parseInt(distOpt.split(":")[2]);
                if (!isNaN(dist)) {
                    tel.distanceSum += dist;
                    tel.distanceCount++;
                    if (dist > tel.maxDistance) tel.maxDistance = dist;
                }
            }
        }

        // 5. Save Breakdown by Defense (Fort / Ref / Will)
        if (isSave) {
            let saveKey = null;
            if (domains.includes("fortitude") || lowerText.includes("fortitude")) saveKey = "fortitude";
            else if (domains.includes("reflex") || lowerText.includes("reflex")) saveKey = "reflex";
            else if (domains.includes("will") || lowerText.includes("will")) saveKey = "will";
            if (saveKey && tel.savesByType[saveKey]) {
                tel.savesByType[saveKey].total++;
                if (isCrit) tel.savesByType[saveKey].resisted += 1.0;
                else if (isSucc) tel.savesByType[saveKey].resisted += 0.5;
            }
        }

        // 6. Reaction Economy & Idiot-Proof Off-Turn Strike Arbitration
        const isExplicitReaction =
            options.includes("item:action-cost:reaction") ||
            messageItem?.system?.actionType?.value === "reaction" ||
            options.some(o => this.EXPLICIT_REACTION_SLUGS.includes(o));

        if (isExplicitReaction || (isAttack && isOffTurn)) {
            reactionTriggered = true;
            const info = this.inspectActorReactions(msgActor);
            const cycleCount = (reactionsThisCycle || 0) + 1;
            tel.reactions++;

            if (!isExplicitReaction && isOffTurn) {
                tel.inferredReactions++;
                if (info.hasStrikeReaction) {
                    tags.push(`⚡ Inferred: ${info.strikeReactionName}`);
                    extraLines.push(`<span style="color:#44ddff;">⚡ Off-turn strike inferred as <b>${info.strikeReactionName}</b> (Reaction #${cycleCount}/${info.maxReactions === 99 ? "∞" : info.maxReactions})</span>`);
                    if (cycleCount > info.maxReactions) {
                        arbitrationFlag = `Multiple Off-Turn Strikes (#${cycleCount}/${info.maxReactions}): No extra reaction feat (e.g., Tactical Reflexes) detected on sheet. Verify Readied Action, ally grant, or forgotten turn advance.`;
                    }
                } else {
                    tags.push("⚖️ Arbitrate: Off-Turn Strike");
                    arbitrationFlag = `Off-Turn Strike: ${actorStats.name} has no strike-reaction feat on sheet. Verify Readied Action, ally reaction grant, or out-of-turn roll.`;
                }
            } else if (isExplicitReaction && cycleCount > info.maxReactions) {
                tags.push("⚖️ Arbitrate: Multi-Reaction");
                arbitrationFlag = `Multiple Reactions (#${cycleCount}/${info.maxReactions}) in one turn cycle. Verify extra reaction feat or forgotten turn advance.`;
            }

            if (arbitrationFlag) {
                tel.arbitrationFlags++;
                extraLines.push(`<span style="color:#ff88ff; font-weight:bold;">⚖️ Arbitration Required: ${arbitrationFlag}</span>`);
            }
        }

        return { tags, extraLines, arbitrationFlag, reactionTriggered };
    },

    evaluateApplicationTelemetry(aStats, tStats, app) {
        if (!app || app.isHealing) return;
        const text = app.contextText || "";

        if (aStats) {
            const aTel = this.ensureTelemetry(aStats);
            // Catch PF2e weakness bonus damage (e.g., "weakness 5", "increased by 10")
            const weakRegex = /(?:weakness[^\d]*(\d+)|increased by[^\d]*(\d+))/ig;
            let wMatch;
            let weakBonus = 0;
            while ((wMatch = weakRegex.exec(text)) !== null) {
                weakBonus += parseInt(wMatch[1] || wMatch[2] || 0);
            }
            if (weakBonus > 0) {
                aTel.weaknessDmg += weakBonus;
                aTel.weaknessTriggers++;
            }
            if (app.valueTotal === 0 && /(?:immune|immunity)/i.test(text)) {
                aTel.immunityBlocks++;
            }
        }

        if (tStats && app.isKill && tStats.isAlly) {
            const tTel = this.ensureTelemetry(tStats);
            tTel.timesDowned++;
        }
    },

    evaluateCardTelemetry(actorStats, msgActor, message, context, systemFlags, fullText, isOffTurn, reactionsThisCycle) {
        if (!actorStats) return { arbitrationFlag: null, reactionTriggered: false, detailNote: null };
        const tel = this.ensureTelemetry(actorStats);
        const options = Array.isArray(context?.options) ? context.options : [];
        const item = message.item;
        let arbitrationFlag = null;
        let reactionTriggered = false;
        let detailNote = null;

        // Spell slot & Focus burn
        const isSpell = context.type === "spell-cast" || item?.type === "spell" || !!systemFlags.casting;
        if (isSpell) {
            const traits = item?.system?.traits?.value || [];
            const isCantrip = traits.includes("cantrip") || options.includes("spell:trait:cantrip") || options.includes("item:trait:cantrip");
            const isFocus = traits.includes("focus") || options.includes("spell:trait:focus") || options.includes("item:trait:focus");
            if (isFocus) {
                tel.focusSpent++;
                detailNote = "Focus Point spent.";
            } else if (!isCantrip) {
                const rankOpt = options.find(o => /^(?:spell:rank|item:level):\d+$/.test(o));
                const rank = systemFlags.casting?.level || item?.system?.level?.value || (rankOpt ? parseInt(rankOpt.split(":")[2]) : null);
                if (rank && rank > 0) {
                    const rKey = String(rank);
                    tel.spellsByRank[rKey] = (tel.spellsByRank[rKey] || 0) + 1;
                    detailNote = `Rank ${rank} spell slot expended.`;
                }
            }
        }

        // Consumable burn
        if (item?.type === "consumable" || options.includes("item:type:consumable")) {
            tel.consumablesUsed++;
            detailNote = detailNote ? `${detailNote} Consumable expended.` : "Consumable expended.";
        }

        // Explicit non-attack Reaction cards (Shield Block, Nimble Dodge, Retributive Strike, etc.)
        const isExplicitReaction =
            options.includes("item:action-cost:reaction") ||
            item?.system?.actionType?.value === "reaction" ||
            options.some(o => this.EXPLICIT_REACTION_SLUGS.includes(o));

        if (isExplicitReaction) {
            reactionTriggered = true;
            const info = this.inspectActorReactions(msgActor);
            const cycleCount = (reactionsThisCycle || 0) + 1;
            tel.reactions++;
            if (cycleCount > info.maxReactions) {
                arbitrationFlag = `Multiple Reactions (#${cycleCount}/${info.maxReactions}) in one turn cycle. Verify Quick Shield Block / extra reaction feat or forgotten turn advance.`;
                tel.arbitrationFlags++;
            }
        }

        return { arbitrationFlag, reactionTriggered, detailNote };
    },

    formatActorTelemetry(a) {
        const t = a.telemetry || {};
        const totalOffGuardPct = (t.attacksTotalTracked || 0) > 0 ? Math.round(((t.attacksVsOffGuard || 0) / t.attacksTotalTracked) * 100) : null;
        const avgRange = (t.distanceCount || 0) > 0 ? Math.round(t.distanceSum / t.distanceCount) : null;

        const fmtSave = (obj) => (!obj || !obj.total) ? null : {
            pct: Math.round((obj.resisted / obj.total) * 100),
            total: obj.total
        };
        const saves = {
            fort: fmtSave(t.savesByType?.fortitude),
            ref: fmtSave(t.savesByType?.reflex),
            will: fmtSave(t.savesByType?.will)
        };
        const hasSaveSplit = !!(saves.fort || saves.ref || saves.will);

        const maneuvers = Object.entries(t.maneuvers || {})
            .map(([name, m]) => ({
                name,
                total: m.total,
                succ: m.succ,
                crit: m.crit,
                pct: m.total > 0 ? Math.round((m.succ / m.total) * 100) : 0
            }))
            .sort((x, y) => y.total - x.total);

        const spellRankParts = Object.entries(t.spellsByRank || {})
            .sort((x, y) => parseInt(y[0]) - parseInt(x[0]))
            .map(([r, c]) => `${c}x R${r}`);
        const totalSlots = Object.values(t.spellsByRank || {}).reduce((s, c) => s + c, 0);

        const flatCheckPct = (t.flatChecks || 0) > 0 ? Math.round(((t.flatChecksPassed || 0) / t.flatChecks) * 100) : null;

        const hasAny =
            (t.nearMisses || 0) > 0 || (t.nearCrits || 0) > 0 ||
            maneuvers.length > 0 || totalOffGuardPct !== null || avgRange !== null ||
            (t.flatChecks || 0) > 0 || hasSaveSplit ||
            (t.weaknessDmg || 0) > 0 || (t.immunityBlocks || 0) > 0 ||
            (t.timesDowned || 0) > 0 || (t.recoveryChecks || 0) > 0 ||
            totalSlots > 0 || (t.focusSpent || 0) > 0 || (t.consumablesUsed || 0) > 0 ||
            (t.reactions || 0) > 0 || (t.arbitrationFlags || 0) > 0;

        return {
            hasAny,
            nearMisses: t.nearMisses || 0,
            nearCrits: t.nearCrits || 0,
            offGuardPct: totalOffGuardPct,
            attacksVsOffGuard: t.attacksVsOffGuard || 0,
            attacksTotalTracked: t.attacksTotalTracked || 0,
            flankingAttacks: t.flankingAttacks || 0,
            avgRange,
            maxDistance: t.maxDistance || 0,
            flatChecks: t.flatChecks || 0,
            flatChecksPassed: t.flatChecksPassed || 0,
            flatCheckPct,
            saves,
            hasSaveSplit,
            maneuvers,
            weaknessDmg: t.weaknessDmg || 0,
            weaknessTriggers: t.weaknessTriggers || 0,
            immunityBlocks: t.immunityBlocks || 0,
            timesDowned: t.timesDowned || 0,
            recoveryChecks: t.recoveryChecks || 0,
            recoveryPassed: t.recoveryPassed || 0,
            spellRankStr: spellRankParts.join(", "),
            totalSlots,
            focusSpent: t.focusSpent || 0,
            consumablesUsed: t.consumablesUsed || 0,
            reactions: t.reactions || 0,
            inferredReactions: t.inferredReactions || 0,
            arbitrationFlags: t.arbitrationFlags || 0
        };
    },

    calcDegree(total, dc, d20) {
        let deg = total >= dc + 10 ? 3 : (total >= dc ? 2 : (total > dc - 10 ? 1 : 0));
        if (d20 === 20) deg = Math.min(3, deg + 1);
        if (d20 === 1) deg = Math.max(0, deg - 1);
        return deg;
    },

    evaluateModifierFlips(context, systemFlags, d20Val, totalVal) {
        const flips = [];
        const dcVal = parseInt(context?.dc?.value);
        if (isNaN(dcVal) || d20Val < 1 || d20Val > 20) return flips;

        const actualDeg = this.calcDegree(totalVal, dcVal, d20Val);
        const isTacticalType = (m) => m && (m.enabled === true || m.ignored === false) && m.modifier && (m.type === "status" || m.type === "circumstance");

        // 1. Check active tactical modifiers on the roller (buffs like Bless/Courageous Anthem, debuffs like Frightened/Sickened)
        const rollMods = Array.isArray(systemFlags?.modifiers) ? systemFlags.modifiers : [];
        for (const m of rollMods) {
            if (!isTacticalType(m)) continue;
            if (m.slug === "multiple-attack-penalty" || /multiple attack penalty/i.test(m.label || "")) continue;

            const withoutDeg = this.calcDegree(totalVal - m.modifier, dcVal, d20Val);
            if (m.modifier > 0 && actualDeg > withoutDeg) {
                flips.push({
                    label: m.label,
                    modifier: m.modifier,
                    direction: "upgrade",
                    fromDeg: this.DEGREE_LABELS[withoutDeg],
                    toDeg: this.DEGREE_LABELS[actualDeg],
                    isDefense: false
                });
            } else if (m.modifier < 0 && actualDeg < withoutDeg) {
                flips.push({
                    label: m.label,
                    modifier: m.modifier,
                    direction: "downgrade",
                    fromDeg: this.DEGREE_LABELS[withoutDeg],
                    toDeg: this.DEGREE_LABELS[actualDeg],
                    isDefense: false
                });
            }
        }

        // 2. Check active tactical modifiers on the target DC (e.g., Off-Guard -2, Raise a Shield +2, Cover +2)
        const dcMods = Array.isArray(context?.dc?.modifiers) ? context.dc.modifiers : [];
        for (const m of dcMods) {
            if (!isTacticalType(m)) continue;

            const withoutDc = dcVal - m.modifier;
            const withoutDeg = this.calcDegree(totalVal, withoutDc, d20Val);
            if (m.modifier < 0 && actualDeg > withoutDeg) {
                flips.push({
                    label: m.label,
                    modifier: m.modifier,
                    direction: "upgrade",
                    fromDeg: this.DEGREE_LABELS[withoutDeg],
                    toDeg: this.DEGREE_LABELS[actualDeg],
                    isDefense: false
                });
            } else if (m.modifier > 0 && actualDeg < withoutDeg) {
                flips.push({
                    label: m.label,
                    modifier: m.modifier,
                    direction: "downgrade",
                    fromDeg: this.DEGREE_LABELS[withoutDeg],
                    toDeg: this.DEGREE_LABELS[actualDeg],
                    isDefense: true
                });
            }
        }

        return flips;
    },

    summarizeLedgerForCompare(ledger) {
        const summary = {
            rounds: ledger?.maxRounds || 1,
            durationSec: 0,
            partyDmg: 0, partyEffectiveDmg: 0, partyOverkill: 0,
            enemyDmg: 0,
            partyHeal: 0, partyEffectiveHeal: 0, partyOverheal: 0,
            partyMitigated: 0,
            partyPeakHitTaken: 0,
            partyKills: 0, enemyKills: 0,
            partyD20Sum: 0, partyD20Count: 0,
            enemyD20Sum: 0, enemyD20Count: 0,
            modFlips: 0,
            partyDowns: 0,
            partySlotsSpent: 0,
            partyConsumables: 0,
            partyReactions: 0,
            partyWeaknessDmg: 0,
            partyNearMisses: 0,
            actors: {}
        };
        if (!ledger) return summary;

        const logs = Array.isArray(ledger.masterLog) ? ledger.masterLog : Object.values(ledger.masterLog || {});
        logs.forEach(l => {
            if (l.isDivider || l.isTurnSummary) return;
            if (l.round > summary.rounds) summary.rounds = l.round;
            if (Array.isArray(l.modFlips)) summary.modFlips += l.modFlips.length;
            const tActor = ledger.actors?.[l.target];
            if (tActor?.isAlly && (l.type === "Damage" || l.type === "Mitigation") && (l.damageVal || 0) > summary.partyPeakHitTaken) {
                summary.partyPeakHitTaken = l.damageVal;
            }
        });

        Object.values(ledger.actors || {}).forEach(a => {
            const tArr = Array.isArray(a.turnTimes) ? a.turnTimes : Object.values(a.turnTimes || {});
            tArr.forEach(s => summary.durationSec += (s || 0));

            const rolls = Array.isArray(a.d20Rolls) ? a.d20Rolls : Object.values(a.d20Rolls || {});
            let dSum = 0, dCnt = 0;
            rolls.forEach((c, idx) => { dSum += (idx + 1) * (c || 0); dCnt += (c || 0); });

            const dmg = a.damageDealt || 0;
            const ovk = a.overkill || 0;
            const heal = a.healingDealt || 0;
            const ovh = a.overheal || 0;
            const mit = a.mitigated || 0;
            const roundsAct = Math.max(1, tArr.length || summary.rounds);

            if (a.isAlly) {
                summary.partyDmg += dmg;
                summary.partyOverkill += ovk;
                summary.partyEffectiveDmg += Math.max(0, dmg - ovk);
                summary.partyHeal += heal;
                summary.partyOverheal += ovh;
                summary.partyEffectiveHeal += Math.max(0, heal - ovh);
                summary.partyMitigated += mit;
                summary.partyKills += (a.kills || 0);
                summary.partyD20Sum += dSum;
                summary.partyD20Count += dCnt;
                if (a.telemetry) {
                    summary.partyDowns += (a.telemetry.timesDowned || 0);
                    summary.partyConsumables += (a.telemetry.consumablesUsed || 0);
                    summary.partyReactions += (a.telemetry.reactions || 0);
                    summary.partyWeaknessDmg += (a.telemetry.weaknessDmg || 0);
                    summary.partyNearMisses += (a.telemetry.nearMisses || 0);
                    summary.partySlotsSpent += Object.values(a.telemetry.spellsByRank || {}).reduce((s, c) => s + (c || 0), 0);
                }
            } else {
                summary.enemyDmg += dmg;
                summary.enemyKills += (a.kills || 0);
                summary.enemyD20Sum += dSum;
                summary.enemyD20Count += dCnt;
            }

            summary.actors[a.name] = {
                name: a.name,
                isAlly: !!a.isAlly,
                damage: dmg,
                dpr: Math.round((dmg / roundsAct) * 10) / 10,
                healing: heal,
                mitigated: mit,
                kills: a.kills || 0
            };
        });

        summary.partyDpr = Math.round((summary.partyDmg / Math.max(1, summary.rounds)) * 10) / 10;
        summary.enemyDpr = Math.round((summary.enemyDmg / Math.max(1, summary.rounds)) * 10) / 10;
        summary.partyAvgD20 = summary.partyD20Count > 0 ? Math.round((summary.partyD20Sum / summary.partyD20Count) * 10) / 10 : 0;
        summary.enemyAvgD20 = summary.enemyD20Count > 0 ? Math.round((summary.enemyD20Sum / summary.enemyD20Count) * 10) / 10 : 0;
        return summary;
    },

    buildComparison(nameA, ledgerA, nameB, ledgerB) {
        if (!nameA || !nameB || !ledgerA || !ledgerB) {
            return { hasBoth: false, nameA, nameB, rows: [], actorDiffs: [] };
        }

        const a = this.summarizeLedgerForCompare(ledgerA);
        const b = this.summarizeLedgerForCompare(ledgerB);

        const fmtTime = (secs) => {
            const m = Math.floor(secs / 60);
            const s = Math.floor(secs % 60);
            return m > 0 ? `${m}m ${s}s` : `${s}s`;
        };

        const makeRow = (label, vA, vB, { displayA = null, displayB = null, unit = "", higherIsBetter = null } = {}) => {
            const delta = Math.round((vB - vA) * 10) / 10;
            const sign = delta > 0 ? "+" : "";
            let diffStr = delta === 0 ? "0" : `${sign}${delta}${unit}`;
            if (unit === "time") {
                diffStr = delta === 0 ? "0s" : `${delta > 0 ? "+" : "-"}${fmtTime(Math.abs(delta))}`;
            }
            let diffColor = "#888";
            if (delta !== 0 && higherIsBetter !== null) {
                const good = higherIsBetter ? delta > 0 : delta < 0;
                diffColor = good ? "#44ff44" : "#ff6666";
            } else if (delta !== 0) {
                diffColor = "#ffaa00";
            }
            return {
                label,
                valA: displayA !== null ? displayA : `${vA}${unit}`,
                valB: displayB !== null ? displayB : `${vB}${unit}`,
                diffStr,
                diffColor
            };
        };

        const rows = [
            makeRow("Rounds Lasted", a.rounds, b.rounds, { higherIsBetter: null }),
            makeRow("Combat Duration", a.durationSec, b.durationSec, { displayA: fmtTime(a.durationSec), displayB: fmtTime(b.durationSec), unit: "time", higherIsBetter: null }),
            makeRow("Party Damage (Effective)", a.partyDmg, b.partyDmg, {
                displayA: a.partyOverkill ? `${a.partyDmg} (${a.partyEffectiveDmg} Eff)` : `${a.partyDmg}`,
                displayB: b.partyOverkill ? `${b.partyDmg} (${b.partyEffectiveDmg} Eff)` : `${b.partyDmg}`,
                higherIsBetter: true
            }),
            makeRow("Party DPR", a.partyDpr, b.partyDpr, { higherIsBetter: true }),
            makeRow("Enemy Damage Dealt", a.enemyDmg, b.enemyDmg, { higherIsBetter: false }),
            makeRow("Enemy DPR", a.enemyDpr, b.enemyDpr, { higherIsBetter: false }),
            makeRow("Party Healing Burned", a.partyHeal, b.partyHeal, {
                displayA: a.partyOverheal ? `${a.partyHeal} (${a.partyEffectiveHeal} Eff)` : `${a.partyHeal}`,
                displayB: b.partyOverheal ? `${b.partyHeal} (${b.partyEffectiveHeal} Eff)` : `${b.partyHeal}`,
                higherIsBetter: false
            }),
            makeRow("Party Damage Mitigated", a.partyMitigated, b.partyMitigated, { higherIsBetter: true }),
            makeRow("Peak Single Hit Taken (Party)", a.partyPeakHitTaken, b.partyPeakHitTaken, { higherIsBetter: false }),
            makeRow("Party Avg d20", a.partyAvgD20, b.partyAvgD20, { displayA: a.partyAvgD20 || "N/A", displayB: b.partyAvgD20 || "N/A", higherIsBetter: null }),
            makeRow("Enemy Avg d20", a.enemyAvgD20, b.enemyAvgD20, { displayA: a.enemyAvgD20 || "N/A", displayB: b.enemyAvgD20 || "N/A", higherIsBetter: null }),
            makeRow("Tactical Modifier Flips", a.modFlips, b.modFlips, { higherIsBetter: true }),
            makeRow("Party Downs (0 HP)", a.partyDowns, b.partyDowns, { higherIsBetter: false }),
            makeRow("Spell Slots Burned", a.partySlotsSpent, b.partySlotsSpent, { higherIsBetter: false }),
            makeRow("Consumables Used", a.partyConsumables, b.partyConsumables, { higherIsBetter: false }),
            makeRow("Party Reactions Used", a.partyReactions, b.partyReactions, { higherIsBetter: true }),
            makeRow("Weakness Bonus DMG", a.partyWeaknessDmg, b.partyWeaknessDmg, { higherIsBetter: true }),
            makeRow("Heartbreakers (Missed by 1)", a.partyNearMisses, b.partyNearMisses, { higherIsBetter: false })
        ];

        const allNames = new Set([...Object.keys(a.actors), ...Object.keys(b.actors)]);
        const actorDiffs = [];
        allNames.forEach(name => {
            const actA = a.actors[name];
            const actB = b.actors[name];
            const isAlly = actA ? actA.isAlly : actB.isAlly;
            const dmgA = actA ? actA.damage : 0;
            const dmgB = actB ? actB.damage : 0;
            const dmgDelta = dmgB - dmgA;
            const mitA = actA ? actA.mitigated : 0;
            const mitB = actB ? actB.mitigated : 0;
            actorDiffs.push({
                name,
                isAlly,
                dmgA,
                dmgB,
                dmgDeltaStr: dmgDelta > 0 ? `+${dmgDelta}` : `${dmgDelta}`,
                dmgDeltaColor: dmgDelta > 0 ? "#44ff44" : (dmgDelta < 0 ? "#ff6666" : "#888"),
                dprA: actA ? actA.dpr : 0,
                dprB: actB ? actB.dpr : 0,
                mitA,
                mitB
            });
        });
        actorDiffs.sort((x, y) => (y.isAlly - x.isAlly) || ((y.dmgA + y.dmgB) - (x.dmgA + x.dmgB)));

        return { hasBoth: true, nameA, nameB, rows, actorDiffs };
    },

    buildAfterActionReport(encLabel, ctx) {
        const pcs = ctx.pcs || [];
        const totalPartyDmg = pcs.reduce((s, p) => s + (p.damageDealt || 0), 0);
        const totalPartyOverkill = pcs.reduce((s, p) => s + (p.overkill || 0), 0);
        const totalPartyHeal = pcs.reduce((s, p) => s + (p.healingDealt || 0), 0);

        const topDps = pcs[0];
        const topHealer = [...pcs].sort((a, b) => (b.healingDealt || 0) - (a.healingDealt || 0))[0];
        const topAssist = [...pcs].sort((a, b) => (b.assists || 0) - (a.assists || 0))[0];
        const topHit = [...pcs].sort((a, b) => (b.maxDamageDealt || 0) - (a.maxDamageDealt || 0))[0];

        const pb = ctx.pitBoss || {};
        const syn = pb.synergy || {};
        const topMod = (pb.modImpact && pb.modImpact.length > 0) ? pb.modImpact[0] : null;

        let rows = "";
        if (topDps && topDps.damageDealt > 0) {
            rows += `<div><b style="color:#ff6666;">Top Damage:</b> ${topDps.name} (${topDps.damageDealt} DMG | ${topDps.dpr} DPR | ${topDps.kills}K/${topDps.assists}A)</div>`;
        }
        if (topHit && topHit.maxDamageDealt > 0) {
            rows += `<div><b style="color:#44aaff;">Biggest Action:</b> ${topHit.name} (${topHit.maxDamageDealt} DMG)</div>`;
        }
        if (topHealer && topHealer.healingDealt > 0) {
            rows += `<div><b style="color:#44ff44;">Top Healer:</b> ${topHealer.name} (${topHealer.healingDealt} HP)</div>`;
        }
        if (syn.wallMitigated > 0) {
            rows += `<div><b style="color:#44aaff;">Iron Wall:</b> ${syn.wallName} (${syn.wallMitigated} BLKD)</div>`;
        }
        if (topAssist && topAssist.assists > 0) {
            rows += `<div><b style="color:#ffaa00;">Team Player:</b> ${topAssist.name} (${topAssist.assists} Assists)</div>`;
        }
        if (syn.dodgeKing?.total > 0) {
            rows += `<div><b style="color:#44ffaa;">Hardest to Hit:</b> ${syn.dodgeKing.name} (${syn.dodgeKing.pct}% Dodge)</div>`;
        }
        if (syn.saveKing?.total > 0) {
            rows += `<div><b style="color:#aa44ff;">Most Evasive:</b> ${syn.saveKing.name} (${syn.saveKing.pct}% Resist)</div>`;
        }
        if (topMod) {
            rows += `<div><b style="color:#44ddff;">MVP Modifier:</b> ${topMod.label} (${topMod.total} Flips)</div>`;
        }

        let fateHtml = "";
        if (pb.luckiestName && pb.luckiestName !== "N/A") {
            fateHtml += `<span><b style="color:#44ff44;">Hot Dice:</b> ${pb.luckiestName} (${pb.luckiestAvg})</span>`;
        }
        if (pb.unluckiestName && pb.unluckiestName !== "N/A") {
            fateHtml += `<span><b style="color:#ff6666;">Cold Dice:</b> ${pb.unluckiestName} (${pb.unluckiestAvg})</span>`;
        }
        if (pb.nat20King?.count > 0) {
            fateHtml += `<span><b style="color:#ffcc00;">Nat 20s:</b> ${pb.nat20King.name} (${pb.nat20King.count})</span>`;
        }
        if (pb.nat1King?.count > 0) {
            fateHtml += `<span><b style="color:#ff4444;">Nat 1 Curse:</b> ${pb.nat1King.name} (${pb.nat1King.count})</span>`;
        }

        const overkillTag = totalPartyOverkill > 0 ? ` <span style="color:#ff8844; font-size:0.85em;">(${totalPartyOverkill} Overkill)</span>` : "";

        return `
            <div style="background:#0f0f15; color:#eee; border:1px solid #ffaa00; border-radius:5px; padding:10px; font-family:'Signika', sans-serif; font-size:0.9em;">
                <div style="border-bottom:2px solid #ff4444; padding-bottom:6px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
                    <span style="color:#ffaa00; font-weight:bold; font-size:1.1em;"><i class="fas fa-microscope"></i> After-Action Report</span>
                    <span style="color:#aaa; font-size:0.8em;">${ctx.stats?.totalEncounterTimeStr || "0s"}</span>
                </div>
                <div style="color:#ccc; font-size:0.85em; margin-bottom:8px;">
                    <b>Encounter:</b> ${encLabel}<br>
                    <b>Party Output:</b> <span style="color:#ff6666; font-weight:bold;">${totalPartyDmg} DMG</span>${overkillTag}
                    ${totalPartyHeal > 0 ? ` | <span style="color:#44ff44; font-weight:bold;">${totalPartyHeal} HEAL</span>` : ""}
                </div>
                <div style="background:rgba(0,0,0,0.45); border:1px solid #333; border-radius:4px; padding:8px; display:flex; flex-direction:column; gap:4px; line-height:1.35;">
                    ${rows || "<div style='color:#888; font-style:italic;'>No party telemetry recorded.</div>"}
                </div>
                ${fateHtml ? `<div style="margin-top:8px; padding-top:6px; border-top:1px dashed #444; display:flex; flex-wrap:wrap; gap:6px 12px; font-size:0.82em;">${fateHtml}</div>` : ""}
            </div>
        `;
    }
};