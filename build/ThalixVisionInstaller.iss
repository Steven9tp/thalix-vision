#define MyAppName "Thalix Vision"
#define MyAppVersion "7.2.4"
#define MyAppPublisher "Thalix"
#define MyAppExeName "ThalixVision.exe"

[Setup]
AppId={{7B6E3E8C-3B41-4E5B-9A2E-8C1B44D10030}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
ArchitecturesInstallIn64BitMode=x64compatible
DefaultDirName={autopf}\Thalix Vision
DefaultGroupName=Thalix Vision
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=admin
OutputDir=..\dist
OutputBaseFilename=Instalar_Thalix_Vision
SetupIconFile=..\server\static\thalix-logo.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"

[Tasks]
Name: "desktopicon"; Description: "Crear acceso directo en el Escritorio"; GroupDescription: "Accesos directos:"
Name: "startup"; Description: "Iniciar automáticamente al encender Windows"; GroupDescription: "Opciones de inicio:"

[Files]
Source: "..\dist\ThalixVision\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Thalix Vision"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\Desinstalar Thalix Vision"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Thalix Vision"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
Name: "{userstartup}\Thalix Vision"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--silent"; Tasks: startup

[Run]
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision App"""; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""Thalix Vision App"" dir=in action=allow program=""{app}\{#MyAppExeName}"" profile=any enable=yes"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision Puerto 8080"""; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""Thalix Vision Puerto 8080"" dir=in action=allow protocol=TCP localport=8080 profile=any enable=yes"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision SFU 8081"""; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""Thalix Vision SFU 8081"" dir=in action=allow protocol=TCP localport=8081 profile=any enable=yes"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision WebRTC 8082"""; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""Thalix Vision WebRTC 8082"" dir=in action=allow protocol=UDP localport=8082 profile=any enable=yes"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision Beacon 8084"""; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""Thalix Vision Beacon 8084"" dir=in action=allow protocol=UDP localport=8084 profile=any enable=yes"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision Media UDP 8085"""; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""Thalix Vision Media UDP 8085"" dir=in action=allow protocol=UDP localport=8085 profile=any enable=yes"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision HTTPS 8443"""; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""Thalix Vision HTTPS 8443"" dir=in action=allow protocol=TCP localport=8443 profile=any enable=yes"; Flags: runhidden waituntilterminated
Filename: "{app}\{#MyAppExeName}"; Description: "Abrir Thalix Vision ahora"; Flags: nowait postinstall skipifsilent
Filename: "{app}\{#MyAppExeName}"; Flags: nowait postinstall skipifnotsilent

[UninstallRun]
Filename: "taskkill"; Parameters: "/F /IM {#MyAppExeName}"; RunOnceId: "KillThalixVision"; Flags: runhidden waituntilterminated
Filename: "taskkill"; Parameters: "/F /IM thalix_sfu.exe"; RunOnceId: "KillThalixSfu"; Flags: runhidden waituntilterminated
Filename: "taskkill"; Parameters: "/F /IM thalix_capture.exe"; RunOnceId: "KillThalixCapture"; Flags: runhidden waituntilterminated
Filename: "taskkill"; Parameters: "/F /IM thalix_auth.exe"; RunOnceId: "KillThalixAuth"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision App"""; RunOnceId: "DelFwApp"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision Puerto 8080"""; RunOnceId: "DelFwPort"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision SFU 8081"""; RunOnceId: "DelFwSfu"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision WebRTC 8082"""; RunOnceId: "DelFwWebrtc"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision Beacon 8084"""; RunOnceId: "DelFwBeacon"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision Media UDP 8085"""; RunOnceId: "DelFwMediaUdp"; Flags: runhidden waituntilterminated
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""Thalix Vision HTTPS 8443"""; RunOnceId: "DelFwHttps"; Flags: runhidden waituntilterminated

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Exec('taskkill.exe', '/F /IM ThalixVision.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/F /IM thalix_sfu.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/F /IM thalix_capture.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/F /IM thalix_auth.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  UserDataDir, StartupLnk1, StartupLnk2: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    UserDataDir := ExpandConstant('{%USERPROFILE}\.thalix_vision');
    if DirExists(UserDataDir) then
      DelTree(UserDataDir, True, True, True);
    StartupLnk1 := ExpandConstant('{userstartup}\Thalix Vision.lnk');
    if FileExists(StartupLnk1) then
      DeleteFile(StartupLnk1);
    StartupLnk2 := ExpandConstant('{userstartup}\ThalixVision.lnk');
    if FileExists(StartupLnk2) then
      DeleteFile(StartupLnk2);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  UpdatesDir, DestExe, MetaFile: String;
begin
  if CurStep = ssPostInstall then
  begin
    UpdatesDir := ExpandConstant('{app}\updates');
    ForceDirectories(UpdatesDir);
    DestExe := UpdatesDir + '\Instalar_Thalix_Vision.exe';
    if CompareText(ExpandConstant('{srcexe}'), DestExe) <> 0 then
      FileCopy(ExpandConstant('{srcexe}'), DestExe, False);
    MetaFile := UpdatesDir + '\meta_pc.json';
    SaveStringToFile(MetaFile, '{"version":"{#MyAppVersion}"}', False);
  end;
end;
