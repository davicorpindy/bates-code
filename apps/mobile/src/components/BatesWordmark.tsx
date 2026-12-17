import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function BatesWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 72 / 80;
  return (
    <Svg
      accessibilityLabel="Bates Code"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="28 24 72 80"
    >
      <ThemedPath
        d="M28 24H88L100 36V54L90 64L100 74V92L88 104H28V24ZM44 40V88H81L84 85V75L74 65V63L84 53V43L81 40H44Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPath
        d="M50 56H68V72H50V56Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
