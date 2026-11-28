import { AppError } from "./validation";

export const tourMessageVariables={trip:"Harbor kayak tour",guest:"Avery Guest",departure:"Saturday at 10:00 AM",
  balance:"$120.00",meeting:"Meet by the launch gate.",brand:"Harbor Outfitters"};
export type TourVariables=typeof tourMessageVariables;

export function renderTourTemplate(template:string,values:TourVariables) {
  const result=template.replace(/{{\s*([^{}]+?)\s*}}/g,(_,key:string)=>{
    if(!Object.hasOwn(values,key)) throw new AppError("Unknown template variable: "+key);
    return values[key as keyof TourVariables];
  });
  if(result.includes("{{")||result.includes("}}")) throw new AppError("Use two braces on each side of a supported variable.");
  return result;
}
