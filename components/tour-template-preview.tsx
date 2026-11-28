"use client";
import { renderTourTemplate,tourMessageVariables } from "@/lib/tour-message-template";
import { messageOf } from "./ui";

export function TourTemplatePreview({subject,body}:{subject:unknown;body:unknown}) {
  const rendered=previewOf(subject,body);
  if("error" in rendered)return <p className="notice" role="status">{rendered.error}</p>;
  return <section className="pad-divider panel-gap"><h3>Email preview</h3>
    <p className="muted">Supported variables: {Object.keys(tourMessageVariables).map(key=>"{{"+key+"}}").join(", ")}</p>
    <strong>{rendered.subject||"Subject preview"}</strong><p className="trip-itinerary">{rendered.body||"Add a message to preview it."}</p>
  </section>;
}
function previewOf(subject:unknown,body:unknown) {
  try{return {subject:renderTourTemplate(String(subject??""),tourMessageVariables),
    body:renderTourTemplate(String(body??""),tourMessageVariables)};}
  catch(error){return {error:messageOf(error)};}
}
