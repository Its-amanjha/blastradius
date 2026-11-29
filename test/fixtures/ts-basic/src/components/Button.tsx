/** The component that gets rendered by `CheckoutButton`. */
export function Button(props: { label: string; onClick: () => void }) {
  return <button onClick={props.onClick}>{props.label}</button>;
}
