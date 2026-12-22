import { z } from "zod";
import { AppError, parse,uuid } from "./validation";

const line=z.string().regex(/^[0-9a-f-]{36}:[1-9][0-9]?$/i);

export function travelerLines(input:unknown) {
  const values=parse(z.array(line).max(12), input ?? []);
  const tiers=new Map<string,number>();
  for (const value of values) {
    const [rawId,quantity]=value.split(":");
    const id=parse(uuid,rawId).toLowerCase();
    if (tiers.has(id)) throw new AppError("Use each ticket tier once.");
    tiers.set(id,Number(quantity));
  }
  const count=[...tiers.values()].reduce((sum,quantity)=>sum+quantity,0);
  if (count>50) throw new AppError("A booking can include up to 50 guests.");
  return {tiers,count};
}
