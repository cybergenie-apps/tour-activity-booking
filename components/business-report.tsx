"use client";

import { useState,type FormEvent } from "react";
import type { AppRecord } from "@/lib/model";
import type { TourBusinessReport } from "@/lib/business-report";
import { csvCell } from "@/lib/csv";
import { Failure,Money,messageOf,requestJson,Status } from "./ui";

export function BusinessReport({records,zone,onOpen}:{records:AppRecord[];zone:string;onOpen:(row:AppRecord)=>void}) {
  const [today]=useState(()=>new Intl.DateTimeFormat("sv-SE",{timeZone:zone,dateStyle:"short"}).format(new Date()));
  const [report,setReport]=useState<TourBusinessReport>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const recordsById=new Map(records.map(row=>[row.id,row]));
  async function run(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();setError("");setBusy(true);
    try {
      const params=new URLSearchParams(Array.from(new FormData(event.currentTarget),([key,value])=>[key,String(value)]));
      setReport(await requestJson<TourBusinessReport>("business-report?"+params));
    }catch(error){setError(messageOf(error));}finally{setBusy(false);}
  }
  async function open(id:string) {
    setError("");
    try {onOpen(recordsById.get(id)??await requestJson<AppRecord>("tour/report-record?id="+id));}
    catch(error){setError(messageOf(error));}
  }
  function download(trend=false) {
    if(!report)return;
    const receivableColumns=report.reportCash?["Receipts in cents","Refunds in cents","Net receipts in cents"]:[];
    const quantities=["Bookings","Seats booked","Seats offered","Booked value in cents"];
    const header=trend?["Period",report.group==="trip"?"Trip":"Destination",...quantities,...receivableColumns]:
      ["Title","Trip","Destination","Date","Date basis","Status",...quantities,...receivableColumns];
    const rows=(trend?report.trends:report.rows).map(row=>[
      ...("period" in row?[row.period,row.group]:[row.title,row.trip,row.destination,row.date,row.basis,row.state]),
      row.bookings,row.seats,row.capacity,row.booked,...(report.reportCash?[row.receipts,row.refunds,row.receipts-row.refunds]:[]),
    ]);
    const csv=[header,...rows].map(row=>row.map(csvCell).join(",")).join("\r\n");
    const name=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));
    const link=document.createElement("a");link.href=name;link.download=trend?"tour-trends.csv":"business-report.csv";link.click();
    setTimeout(()=>URL.revokeObjectURL(name),1000);
  }
  return <>
    <div className="view-heading"><div><h1>Tour sales and occupancy</h1><p>Departures, bookings and cash movement by trip or destination.</p></div></div>
    <section className="panel feed-panel">
      <form onSubmit={run} className="form-grid">
        <label className="field"><span>From</span><input name="from" type="date" required defaultValue={today}/></label>
        <label className="field"><span>Through</span><input name="through" type="date" required defaultValue={today}/></label>
        <label className="field"><span>Location</span><select name="location"><option value="">All assigned locations</option>
          {records.filter(row=>row.kind==="location").map(row=><option key={row.id} value={row.id}>{row.title}</option>)}</select></label>
        <label className="field"><span>Activity or destination</span><input name="detail" maxLength={180}/></label>
        <label className="field"><span>Group trends by</span><select name="group"><option value="trip">Trip</option>
          <option value="destination">Destination</option></select></label>
        <label className="field"><span>Trend period</span><select name="bucket"><option value="day">Day</option><option value="month">Month</option></select></label>
        <div className="actions">
          <button className="button primary" disabled={busy}>Run report</button>
          {report?<><button type="button" className="button subtle" onClick={()=>download()}>Download CSV</button>
            <button type="button" className="button subtle" onClick={()=>download(true)}>Download trend CSV</button></>:null}
        </div>
      </form>
      {error?<Failure>{error}</Failure>:null}
      {report?<>
        <p className="panel-gap muted">Capacity and booked value follow departure dates.{report.reportCash?
          " Receipts follow payment dates and refunds are counted separately on their recorded dates.":""}</p>
        <dl className="read-grid panel-gap">{report.metrics.map(item=><div key={item.label}><dt>{item.label}</dt>
          <dd><strong>{item.money?Money(item.value):item.value.toLocaleString()}</strong></dd></div>)}</dl>
        <h3>Trends by {report.group}</h3>
        <div className="table-scroll panel-gap"><table>
          <thead><tr><th scope="col">Period</th><th scope="col">{report.group==="trip"?"Trip":"Destination"}</th>
            <th scope="col">Bookings</th><th scope="col">Seats booked / offered</th><th scope="col">Booked value</th>
            {report.reportCash?<><th scope="col">Receipts</th><th scope="col">Refunds</th><th scope="col">Net receipts</th></>:null}
          </tr></thead>
          <tbody>{report.trends.map((row,index)=><tr key={row.period+"-"+index}><th scope="row">{row.period}</th>
            <td>{row.group}</td><td>{row.bookings}</td><td>{row.seats} / {row.capacity}</td><td>{Money(row.booked)}</td>
            {report.reportCash?<><td>{Money(row.receipts)}</td><td>{Money(row.refunds)}</td><td>{Money(row.receipts-row.refunds)}</td></>:null}</tr>)}</tbody>
        </table></div>
        <h3 className="panel-gap">Report records</h3>
        <div className="feed-list">
          {report.rows.map(row=><button key={row.event_key} className="feed-item" type="button" onClick={()=>void open(row.record_id)}>
            <span><strong>{row.title}</strong><small>{row.date} · {row.basis} · {row.trip} · {row.destination}</small></span>
            {row.booked||row.receipts||row.refunds?<span>{Money(row.booked+row.receipts-row.refunds)}</span>:null}<Status value={row.state}/>
          </button>)}
        </div>
        {!report.rows.length?<p className="muted">No matching records.</p>:null}
      </>:null}
    </section>
  </>;
}
