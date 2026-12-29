// Screen and pointer to NV12, on the graphics card. The same arithmetic as
// src/stream/convert.rs, which `showtrak-desktop probe` checks.
//
// Compiled ahead of time by compile.ps1, so that a session does not have to load
// the compiler. After a change here, run that on a Windows machine.

cbuffer Settings : register(b0) {
  float2 Ratio;       // screen pixels per output pixel, for luma
  int2 Size;          // of the monitor as people see it
  int2 PointerAt;
  int2 PointerSize;   // 0 when there is none
  uint Turn;          // quarter turns the picture has in memory
  uint3 Unused;
};

Texture2D<float4> Desktop : register(t0);
Texture2D<float4> Ink : register(t1);
Texture2D<float4> Invert : register(t2);

float4 Vertex(uint id : SV_VertexID) : SV_Position {
  // One triangle that covers everything.
  return float4(id == 1 ? 3 : -1, id == 2 ? -3 : 1, 0, 1);
}

float3 Screen(int2 at) {
  int2 from = at;
  if (Turn == 1) from = int2(at.y, Size.x - 1 - at.x);
  if (Turn == 2) from = Size - 1 - at;
  if (Turn == 3) from = int2(Size.y - 1 - at.y, at.x);
  float3 color = Desktop.Load(int3(from, 0)).rgb;
  int2 inside = at - PointerAt;
  if (all(inside >= 0) && all(inside < PointerSize)) {
    float4 ink = Ink.Load(int3(inside, 0));
    float3 invert = Invert.Load(int3(inside, 0)).rgb;
    color = lerp(color, ink.rgb, ink.a);
    color = float3(uint3(color * 255 + 0.5) ^ uint3(invert * 255 + 0.5)) / 255;
  }
  return color;
}

// The exact mean of the screen pixels that an output pixel covers.
float3 Mean(float2 place, float2 ratio) {
  float2 start = floor(place) * ratio;
  float2 end = min(start + ratio, float2(Size));
  int2 first = int2(floor(start + 0.001));
  int2 last = max(int2(ceil(end - 0.001)), first + 1);
  float3 sum = 0;
  float total = 0;
  [loop] for (int y = first.y; y < last.y; y++) {
    [loop] for (int x = first.x; x < last.x; x++) {
      float2 covered = min(end, float2(x + 1, y + 1)) - max(start, float2(x, y));
      float weight = covered.x * covered.y;
      sum += Screen(int2(x, y)) * weight;
      total += weight;
    }
  }
  return sum / total;
}

float Luma(float4 place : SV_Position) : SV_Target {
  return (16 + 219 * dot(Mean(place.xy, Ratio), float3(0.2126, 0.7152, 0.0722))) / 255;
}

float2 Chroma(float4 place : SV_Position) : SV_Target {
  float3 color = Mean(place.xy, Ratio * 2);
  float blue = dot(color, float3(-0.1146, -0.3854, 0.5));
  float red = dot(color, float3(0.5, -0.4542, -0.0458));
  return (128 + 224 * float2(blue, red)) / 255;
}
