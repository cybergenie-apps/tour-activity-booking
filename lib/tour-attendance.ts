import { admin,first,must } from "./database";
import type { AppRecord,Profile } from "./model";
import { assertOperator,assertReader,recordById } from "./records";

export async function changeTourAttendance(profile:Profile,id:string,version:number,noShow:boolean) {
  assertOperator(profile);
  const db=admin();
  assertReader(profile,await recordById(db,id));
  const updated=must(await db.rpc("app_mark_tour_no_show",{p_actor:profile.id,p_id:id,p_version:version,p_mark:noShow}));
  return first(updated as AppRecord|AppRecord[]);
}
