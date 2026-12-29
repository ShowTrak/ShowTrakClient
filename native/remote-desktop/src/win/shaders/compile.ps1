# Compiles convert.hlsl next to this file into the three .cso files the program
# carries. Needs nothing but Windows itself.
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Native -Name Compiler -MemberDefinition @'
[DllImport("d3dcompiler_47.dll")]
public static extern int D3DCompile(byte[] source, IntPtr length, string name, IntPtr defines,
  IntPtr include, string entry, string target, uint flags1, uint flags2, out IntPtr code, out IntPtr errors);
[UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate IntPtr Get(IntPtr self);
public static byte[] Bytes(IntPtr blob) {
  IntPtr table = Marshal.ReadIntPtr(blob);
  var pointer = (Get)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(table, 3 * IntPtr.Size), typeof(Get));
  var size = (Get)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(table, 4 * IntPtr.Size), typeof(Get));
  byte[] data = new byte[(int)size(blob)];
  Marshal.Copy(pointer(blob), data, 0, data.Length);
  return data;
}
'@
$source = [IO.File]::ReadAllBytes("$PSScriptRoot\convert.hlsl")
foreach ($shader in @(@('Vertex', 'vs_4_0'), @('Luma', 'ps_4_0'), @('Chroma', 'ps_4_0'))) {
  $code = [IntPtr]::Zero; $errors = [IntPtr]::Zero
  # 0x8000: the highest optimisation level.
  $result = [Native.Compiler]::D3DCompile($source, $source.Length, 'convert.hlsl', 0, 0, $shader[0], $shader[1], 0x8000, 0, [ref]$code, [ref]$errors)
  if ($errors -ne [IntPtr]::Zero) { [Text.Encoding]::ASCII.GetString([Native.Compiler]::Bytes($errors)) }
  if ($result -ne 0) { throw "$($shader[0]) does not compile" }
  [IO.File]::WriteAllBytes("$PSScriptRoot\$($shader[0].ToLower()).cso", [Native.Compiler]::Bytes($code))
}
