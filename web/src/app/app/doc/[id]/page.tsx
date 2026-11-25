import DocClient from "./DocClient";

export function generateStaticParams() {
  return [{ id: "_" }];
}

export default function DocPage() {
  return <DocClient />;
}
