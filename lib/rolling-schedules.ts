import { createHash } from "node:crypto";
import { admin,must } from "./database";
import type { AppRecord,Profile } from "./model";
import { numberValue,stringValue } from "./model";
import { assertOperator,assertReader,defaultZone,draftFor,entityFor,prepareRecord,recordById } from "./records";
import { AppError } from "./validation";
import { rollingSlots,weeklySlots,type SeriesResult,type WeeklySlot } from "./weekly-sessions";

function occurrenceId(source:string,day:string) {
  const hash = createHash("sha256").update("occurrence:"+source+":"+day).digest("hex");
  return hash.slice(0,8)+"-"+hash.slice(8,12)+"-4"+hash.slice(13,16)+"-a"+hash.slice(17,20)+"-"+hash.slice(20,32);
}

async function materialize(source:AppRecord, slots:WeeklySlot[], profile?:Profile, rule?:AppRecord) {
  if (!slots.length) return [];
  const db = admin();
  const base = draftFor(entityFor(source.kind),source.kind,source.data,source.title);
  const copies = await Promise.all(slots.map(async slot => {
    if (slot.issue) return {day:slot.day,issue:slot.issue};
    const prepared = await prepareRecord(db,{...base,id:occurrenceId(source.id,slot.day),status:"open",data:{
      ...base.data,starts_at:slot.startsAt,ends_at:slot.endsAt,
    }},undefined,profile);
    return {day:slot.day,row:prepared.row,resources:prepared.resources};
  }));
  return must(await db.rpc("app_materialize_schedule",{
    p_actor:profile?.id ?? null,p_source:source.id,p_version:source.version,p_copies:copies,
    p_rule:rule?.id ?? null,p_rule_version:rule?.version ?? null,
  })) as SeriesResult[];
}

export async function manualWeeklyCopies(profile:Profile,id:string,version:number,count:number) {
  assertOperator(profile);
  const source = await recordById(admin(),id);
  assertReader(profile,source);
  if (source.kind!=="session" || source.status!=="open" || !source.starts_at || !source.ends_at ||
    Date.parse(source.starts_at)<=Date.now()) throw new AppError("Use an open session with an upcoming start time.",409,"SCHEDULE");
  if (source.version!==version) throw new AppError("This session changed. Reopen it before creating copies.",409,"STALE");
  const zone = stringValue(source.data.timezone) || defaultZone;
  return materialize(source,weeklySlots(source.starts_at,source.ends_at,zone,count),profile);
}

export async function processRollingSchedules() {
  const db = admin();
  const rules = must(await db.from("app_records").select("*").eq("kind","schedule_rule").eq("status","active")
    .order("updated_at").limit(50)) as AppRecord[];
  let created = 0;
  for (const rule of rules) {
    try {
      if (!rule.parent_id) continue;
      const source = await recordById(db,rule.parent_id);
      if (!source.starts_at || !source.ends_at || ["archived","cancelled"].includes(source.status)) continue;
      const zone = stringValue(source.data.timezone) || defaultZone;
      const today = new Intl.DateTimeFormat("sv-SE",{timeZone:zone,dateStyle:"short"}).format(new Date());
      const slots = rollingSlots({
        start:source.starts_at,end:source.ends_at,zone,today,from:stringValue(rule.data.effective_on),
        days:numberValue(rule.data.horizon_days) || 56,cadence:rule.data.cadence==="Monthly" ? "monthly":"weekly",
        blackouts:stringValue(rule.data.blackouts).split(/\s+/).filter(Boolean),
      }).filter(slot=>slot.issue || Date.parse(slot.startsAt)>Date.now());
      if (!slots.length) continue;
      const existing = must(await db.from("app_records").select("id").in("id",slots.map(slot=>occurrenceId(source.id,slot.day)))) as {id:string}[];
      const skipped = new Set(existing.map(row=>row.id));
      const results = await materialize(source,slots.filter(slot=>!skipped.has(occurrenceId(source.id,slot.day))).slice(0,12),undefined,rule);
      created += results.filter(row=>row.state==="created").length;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      console.warn("Rolling schedule processing deferred",{code:error.code,rule:rule.id});
    }
  }
  return created;
}
