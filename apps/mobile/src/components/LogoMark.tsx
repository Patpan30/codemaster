import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function LogoMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 99 / 85;
  return (
    <Svg
      accessibilityLabel="Multitasking"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="14.5 21.5 99 85"
    >
      <ThemedPath
        d="M31.5 98L31.5 30A8.5 8.5 0 0 0 14.5 30L14.5 98A8.5 8.5 0 0 0 31.5 98ZM96.5 30L96.5 98A8.5 8.5 0 0 0 113.5 98L113.5 30A8.5 8.5 0 0 0 96.5 30ZM39.73 40.41L56.73 68.41A8.5 8.5 0 0 0 71.27 59.59L54.27 31.59A8.5 8.5 0 0 0 39.73 40.41ZM71.27 68.41L88.27 40.41A8.5 8.5 0 0 0 73.73 31.59L56.73 59.59A8.5 8.5 0 0 0 71.27 68.41Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
