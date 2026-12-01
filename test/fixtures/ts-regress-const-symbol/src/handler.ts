import { attempt } from "./limiter";

export function handle(): boolean {
  return attempt(1);
}
