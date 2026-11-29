import moment from "moment";

export function today(): string {
  return moment().format("YYYY-MM-DD");
}
