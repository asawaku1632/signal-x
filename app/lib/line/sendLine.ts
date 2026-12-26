import { deliverLineText } from "@/app/lib/line/messageDelivery";

export function sendLine(message: string) {
  return deliverLineText(message);
}
