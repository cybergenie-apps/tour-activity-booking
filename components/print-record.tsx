"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { savedBookingAnswers } from "@/lib/booking-questions";
import { definition } from "@/lib/definition";
import type { AppDefinition, AppRecord, Profile, ReferenceRecord } from "@/lib/model";
import { isOperator, stringValue } from "@/lib/model";
import { displayDate, displayDetail, Failure, Glyph, lineItems, messageOf, Money, requestJson, Status } from "./ui";

const app:AppDefinition = definition;

export function PrintRecord({id}:{id:string}) {
  const [rows,setRows] = useState<AppRecord[]>([]);
  const [shared,setShared]=useState<ReferenceRecord[]>([]);
  const [manifest,setManifest]=useState<{reservation_id:string;position:number;participant:string;signer:string}[]>([]);
  const [error,setError] = useState("");
  useEffect(() => {
    let current = true;
    requestJson<{records:AppRecord[];shared:ReferenceRecord[];profile:Profile}>("workspace").then(({records,shared,profile}) => {
      if (!isOperator(profile)) throw new Error("Sign in as staff to view this document.");
      if (!records.some((row)=>row.id===id)) throw new Error("The document could not be found.");
      if(current){setRows(records);setShared(shared);}
      if(records.some(row=>row.id===id&&row.kind==="departure")) {
        requestJson<{manifest:{reservation_id:string;position:number;participant:string;signer:string}[]}>("record?id="+id).then(result=>{if(current)setManifest(result.manifest);})
          .catch(error=>{if(current)setError(messageOf(error));});
      }
    }).catch((error)=>{if(current)setError(messageOf(error));});
    return ()=>{current=false;};
  },[id]);
  const record = rows.find((row)=>row.id===id);
  const entity = app.entities.find(({key})=>key===record?.kind);
  const items = lineItems(record?.data.line_items);
  const related = rows.filter((row)=>row.parent_id===id);
  const answers=new Map<string,ReturnType<typeof savedBookingAnswers>>(entity?.document==="Manifest"?related.map(row=>[
    row.id,savedBookingAnswers(row.data.booking_question_schema,row.data.booking_answers),
  ]):[]);
  const showAnswers=[...answers.values()].some(items=>items.length>0);
  const zone = stringValue(record?.data.timezone) || "America/Los_Angeles";
  const references=[...rows,...shared];
  const customer = rows.find((row)=>row.id===record?.customer_id);
  return <main className="print-frame">
    <header className="print-controls actions"><Link href="/workspace" className="button subtle"><Glyph name="left"/> Workspace</Link>
      {record ? <button className="button primary" onClick={()=>window.print()}>Print or save PDF</button>:null}</header>
    {error ? <Failure>{error}</Failure>:!record ? <p>Loading document…</p>:<article className="print-paper">
      <p className="eyebrow">{app.title} · {entity?.document ?? entity?.label}</p>
      <div className="section-heading"><h1>{record.title}</h1><Status value={record.status}/></div>
      {customer ? <p>Prepared for {customer.title}{customer.data.company ? " · "+stringValue(customer.data.company):""}</p>:null}
      {record.starts_at ? <p>{displayDate(record.starts_at,zone)}{record.ends_at ? " – "+displayDate(record.ends_at,zone):""} · {zone}</p>:null}
      <dl className="read-grid">
        {entity?.fields.filter((field)=>field.type!=="lines" && !["starts_at","ends_at"].includes(field.key) &&
          record.data[field.key]!=null && record.data[field.key]!=="" && record.data[field.key]!==false).map((field)=>{
          const raw=record.data[field.key];
          const value=field.type==="reference" ? references.find((row)=>row.id===raw)?.title :
            field.type==="references" && Array.isArray(raw) ? raw.map((id)=>references.find((row)=>row.id===id)?.title).filter(Boolean) : raw;
          if(Array.isArray(value)&&!value.length)return null;
          return <div key={field.key} className={field.type==="textarea"?"wide":""}>
            <dt>{field.label}</dt><dd>{displayDetail(field,value,zone)}</dd></div>;
        })}
      </dl>
      {items.length ? <table><thead><tr><th>Description</th><th>Quantity</th><th>Unit price</th><th>Total</th></tr></thead>
        <tbody>{items.map((line,index)=><tr key={index}><td>{line.description}</td><td>{line.quantity}</td>
          <td>{Money(line.unit_cents)}</td><td>{Money(line.unit_cents*line.quantity)}</td></tr>)}</tbody></table>:null}
      {record.amount_cents ? <p className="print-total">Total <strong>{Money(record.amount_cents)}</strong></p>:null}
      {record.data.signed_name ? <p className="notice">Accepted by {stringValue(record.data.signed_name)} · {displayDate(stringValue(record.data.signed_at),zone)}</p>:null}
      {related.length ? <><h2>{entity?.document==="Manifest" ? "Guest manifest" : entity?.document==="Roster" ? "Attendance roster" : "Linked work"}</h2>
        <table><thead><tr><th>Item</th><th>Customer or assignee</th><th>Status</th>
          {entity?.document==="Manifest"?<><th>Guests</th><th>Waiver</th>{showAnswers?<th>Trip answers</th>:null}</>:null}</tr></thead>
          <tbody>{related.map((row)=><tr key={row.id}><td>{row.title}</td><td>{references.find((item)=>item.id===row.customer_id)?.title ?? "—"}</td>
            <td>{row.status==="confirmed"&&row.data.no_show_at?"No-show":row.status}</td>
            {entity?.document==="Manifest"?<><td>{String(row.data.quantity??1)}</td><td>
              {row.data.waiver_text?((Number(row.data.participants_signed_count??0)>=Number(row.data.quantity??1))?
                "Signed":String(row.data.participants_signed_count??0)+" of "+String(row.data.quantity??1)+" signed"):"No waiver"}
              {manifest.filter(item=>item.reservation_id===row.id).map(item=><small key={item.position} className="manifest-signature">
                {item.position}. {item.participant} · Signed by {item.signer}</small>)}
            </td>{showAnswers?<td>{answers.get(row.id)?.map(item=>
              <small key={item.key} className="manifest-signature"><strong>{item.label}</strong> · {item.value}</small>)}</td>:null}</>:null}
          </tr>)}</tbody></table></>:null}
    </article>}
  </main>;
}
