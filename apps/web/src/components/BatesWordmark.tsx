import type { SVGProps } from "react";

export function BatesWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg aria-label="Bates Code" viewBox="28 24 72 80" fill="none" {...props}>
      <path
        d="M28 24H88L100 36V54L90 64L100 74V92L88 104H28V24ZM44 40V88H81L84 85V75L74 65V63L84 53V43L81 40H44Z"
        fill="currentColor"
      />
      <path d="M50 56H68V72H50V56Z" fill="currentColor" />
    </svg>
  );
}
