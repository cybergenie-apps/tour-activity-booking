import { parse, travelerTierInput } from "./validation";

export function travelerLines(input:unknown) {
  const values=parse(travelerTierInput,input ?? []);
  const tiers=new Map<string,number>();
  for (const value of values) {
    const [id,quantity]=value.split(":");
    tiers.set(id,Number(quantity));
  }
  const count=[...tiers.values()].reduce((sum,quantity)=>sum+quantity,0);
  return {tiers,count};
}
