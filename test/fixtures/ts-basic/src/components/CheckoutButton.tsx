import { Button } from "./Button.js";

/** A `.tsx` component rendering another component: expected edge kind `renders`, `resolved`. */
export function CheckoutButton(props: { total: number; onCheckout: () => void }) {
  return (
    <div className="checkout">
      <Button label={`Pay ${props.total}`} onClick={props.onCheckout} />
    </div>
  );
}
