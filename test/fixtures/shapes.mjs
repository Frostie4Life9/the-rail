// Flat-lay outlines for drawn test scenes, in a 300x400 frame (the camera's fixed-outline shapes, index.html SIL).
export const SHAPES = {
  tee: [[116, 40], [133, 52], [150, 54], [167, 52], [184, 40], [246, 56], [282, 86], [264, 124], [246, 112], [248, 308], [52, 308], [54, 112], [36, 124], [18, 86], [54, 56]],
  pants: [[82, 22], [218, 22], [234, 318], [164, 318], [150, 116], [136, 318], [66, 318]],
  sweat: [[116, 42], [150, 60], [184, 42], [234, 56], [254, 64], [260, 92], [282, 286], [250, 294], [234, 136], [236, 304], [64, 304], [66, 136], [50, 294], [18, 286], [40, 92], [46, 64], [66, 56]],
};
export function inPoly(P, x, y) {
  let c = false;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [xi, yi] = P[i], [xj, yj] = P[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
