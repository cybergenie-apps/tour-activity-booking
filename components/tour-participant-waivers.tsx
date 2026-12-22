"use client";

import { useState,type FormEvent } from "react";
import type { PortalView } from "@/lib/model";
import { ApiError,Failure,messageOf,requestJson } from "./ui";

export function TourParticipantWaivers({token,slots,revision,refresh}:{
  token:string;slots:NonNullable<PortalView["participants"]>;revision:string;refresh:(review?:boolean)=>Promise<void>;
}) {
  const [position,setPosition]=useState<number|null>(null);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();setError("");setBusy(true);setNotice("");
    const form=new FormData(event.currentTarget);
    try {
      await requestJson("tour/waiver",{token,position,revision,participant:form.get("participant"),signer:form.get("signer"),agree:form.get("agree")==="on"});
      await refresh();setPosition(null);setNotice("Waiver signed.");
    }catch(error){
      setError(messageOf(error));
      if(error instanceof ApiError&&error.code==="STALE") {
        setPosition(null);
        await refresh(true).catch(()=>{});
      }
    }finally{setBusy(false);}
  }
  return <section className="panel feed-panel panel-gap">
    <h2>Participant waivers</h2>
    {error?<Failure>{error}</Failure>:null}{notice?<p className="notice" role="status">{notice}</p>:null}
    {slots.map(slot=><div className="feed-item" key={slot.position}>
      <span><strong>{slot.participant||"Participant "+slot.position}</strong>{slot.signer?<small>Signed by {slot.signer}</small>:null}</span>
      {slot.signedAt?<span>Signed</span>:<button className="button subtle small" type="button" onClick={()=>setPosition(slot.position)}>Sign waiver {slot.position}</button>}
    </div>)}
    {position?<form key={position} onSubmit={submit} className="form-grid panel-gap">
      <label className="field"><span>Participant {position} name</span><input name="participant" minLength={2} maxLength={120} required/></label>
      <label className="field"><span>Your full name</span><input name="signer" minLength={2} maxLength={120} required/></label>
      <label className="toggle-line wide"><input name="agree" type="checkbox" required/><span>I agree to the waiver above and am signing for this participant.</span></label>
      <div className="actions"><button className="button primary" disabled={busy}>Submit waiver</button></div>
    </form>:null}
  </section>;
}
