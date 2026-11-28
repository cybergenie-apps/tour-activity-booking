import { z } from "zod";
import { AppError } from "./validation";

const schema=z.array(z.object({key:z.string().regex(/^q[0-7]$/),label:z.string().min(1).max(100),
  type:z.enum(["text","yes/no","choice"]),required:z.boolean(),choices:z.array(z.string().min(1).max(60)).max(10)})).max(8);
export type BookingQuestion=z.infer<typeof schema>[number];

export function bookingQuestions(value:unknown):BookingQuestion[] {
  const rows=typeof value==="string"?value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean):[];
  const fields=rows.map((line,index)=>{
    const [label,type,required,options,...unexpected]=line.split("|").map(part=>part.trim());
    const kind=type?.toLowerCase()||"text";
    if(unexpected.length||required&&!["required","optional"].includes(required.toLowerCase())||options&&kind!=="choice")
      throw new AppError("Use Question | Text, Yes/No or Choice | Required or Optional | Choices.");
    const choices=kind==="choice"?(options??"").split(",").map(value=>value.trim()).filter(Boolean):[];
    if(kind==="choice"&&(choices.length<2||new Set(choices.map(item=>item.toLowerCase())).size!==choices.length))
      throw new AppError("Choose at least two distinct options for "+label+".");
    return {key:"q"+index,label,type:kind,required:required?.toLowerCase()==="required",choices};
  });
  const parsed=schema.safeParse(fields);
  if(!parsed.success)throw new AppError("Enter up to eight questions with valid types and choices.");
  if(new Set(parsed.data.map(item=>item.label.toLowerCase())).size!==parsed.data.length)
    throw new AppError("Use a different label for each booking question.");
  return parsed.data;
}

export function savedQuestions(input:unknown) {
  if(typeof input!=="string")return [];
  try {return schema.safeParse(JSON.parse(input)).data??[];}
  catch {return [];}
}

const answers=z.record(z.string().regex(/^q[0-7]$/),z.string().trim().max(200));
export function validateBookingAnswers(fields:BookingQuestion[],input:unknown) {
  const parsed=answers.safeParse(input??{});
  if(!parsed.success)throw new AppError("Check the trip question answers.");
  if(Object.keys(parsed.data).some(key=>!fields.some(field=>field.key===key)))
    throw new AppError("The trip questions changed. Review the current form.",409,"OFFER");
  return Object.fromEntries(fields.map(field=>{
    const value=parsed.data[field.key]??"";
    if(!value&&field.required)throw new AppError(field.label+" is required.");
    if(value&&(field.type==="choice"&&!field.choices.includes(value)||field.type==="yes/no"&&!["Yes","No"].includes(value)))
      throw new AppError("Choose an available answer for "+field.label+".");
    return [field.key,value];
  }));
}

export function savedBookingAnswers(questions:unknown,input:unknown) {
  if(typeof input!=="string")return [];
  try {
    const parsed=answers.safeParse(JSON.parse(input));
    if(!parsed.success)return [];
    const values=parsed.data;
    return savedQuestions(questions).flatMap(({key,label})=>values[key]?[{key,label,value:values[key]}]:[]);
  }catch {return [];}
}
