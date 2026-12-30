import { expect, it } from "vitest";
import { audioTrackToExtract, type EmbeddedTrack } from "./embedded";

const audio = (
  index: number,
  options: Partial<EmbeddedTrack> = {},
): EmbeddedTrack => ({
  index,
  type: "audio",
  codec: "aac",
  language: "",
  title: "",
  default: false,
  supported: true,
  ...options,
});

it("does not extract the audio stream the browser already plays natively", () => {
  expect(audioTrackToExtract([audio(1, { default: true })])).toBeUndefined();
  expect(
    audioTrackToExtract([audio(1, { default: true }), audio(2)]),
  ).toBeUndefined();
  expect(audioTrackToExtract([audio(1)])).toBeUndefined();
});

it("extracts a non-native default audio track", () => {
  const preferred = audio(2, { default: true });
  expect(audioTrackToExtract([audio(1), preferred])).toEqual(preferred);
  expect(
    audioTrackToExtract([audio(1, { supported: false }), preferred]),
  ).toBeUndefined();
});

it("ignores non-audio and unsupported tracks", () => {
  const subtitle: EmbeddedTrack = {
    ...audio(1, { default: true }),
    type: "subtitle",
  };
  expect(audioTrackToExtract([subtitle])).toBeUndefined();
  expect(
    audioTrackToExtract([audio(1, { default: true, supported: false })]),
  ).toBeUndefined();
});
