import { Button, Chip, Icons } from "../index";

export function Header() {
  return (
    <div>
      <Button>hi</Button>
      <Chip label="chip" />
      <Icons.Chip label="icon" />
    </div>
  );
}
