$ErrorActionPreference = 'Stop'
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('UpgradeObservation'), 'Run')
$type = $assembly.DefineDynamicModule('Native').DefineType('Native', 'Public,Abstract,Sealed')
function Import-Native($dll, $name, $result, [type[]]$parameters) {
    $method = $type.DefinePInvokeMethod($name, $dll, $name, 'Public,Static,PinvokeImpl', 'Standard', $result, $parameters, 'Winapi', 'Unicode')
    $method.SetImplementationFlags('PreserveSig')
}
$ptr = [IntPtr]
$refPtr = $ptr.MakeByRefType()
$nil = [IntPtr]::Zero
$marshal = [Runtime.InteropServices.Marshal]
