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
            makeRow("Tactical Modifier Flips", a.modFlips, b.modFlips, { higherIsBetter: true })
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