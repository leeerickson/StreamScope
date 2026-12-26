; Inno Setup script for the Windows installer (StreamScope-Setup.exe).
; Built by CI after StreamScope.exe is published and signed:
;   iscc /DAppVersion=1.17.9 /DSourceDir=..\publish /DOutputDir=..\dist installer\StreamScope.iss
;
; Installs for the current user by default (no administrator prompt) into %LOCALAPPDATA%\Programs\StreamScope, so
; in-app updates can replace StreamScope.exe without asking for admin rights. "Install for all users" is offered in
; the first dialog and installs into Program Files instead.
; The exe stays the same single file as the portable download; the installer only adds shortcuts, an entry in
; Apps & features / Programs and Features, and an uninstaller.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\publish"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif

#define AppName "SI StreamScope"
#define AppExe "StreamScope.exe"
#define Publisher "Streaming Idiot"
#define AppUrl "https://github.com/leeerickson/StreamScope"

[Setup]
; AppId must never change: it is how Windows recognises an installed StreamScope when upgrading or uninstalling
AppId={{6F1C2B8E-5A3D-4E7B-9C21-7D4E8A0F3B15}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#Publisher}
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}/issues
AppUpdatesURL={#AppUrl}/releases
VersionInfoVersion={#AppVersion}
VersionInfoProductName={#AppName}
VersionInfoDescription={#AppName} Setup
DefaultDirName={autopf}\StreamScope
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog commandline
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\{#AppExe}
SetupIconFile=..\assets\StreamScope.ico
WizardStyle=modern
OutputDir={#OutputDir}
OutputBaseFilename=StreamScope-Setup
; the exe is already a ~250 MB self-contained bundle; plain compression keeps the build fast
Compression=lzma2/normal
SolidCompression=no
CloseApplications=yes
RestartApplications=no
ChangesAssociations=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SourceDir}\{#AppExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\web\guide.html"; DestDir: "{app}"; DestName: "StreamScope Guide.html"; Flags: ignoreversion skipifsourcedoesntexist
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"; WorkingDir: "{app}"
Name: "{autoprograms}\{#AppName} Guide"; Filename: "{app}\StreamScope Guide.html"; Check: GuideExists
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; leftovers of in-app updates next to the exe
Type: files; Name: "{app}\StreamScope.exe.previous"
; engines StreamScope unpacks on first run, and caches. These come back on the next launch if it is reinstalled.
; Settings (%APPDATA%\StreamScope), logs, and your snapshots, clips and recordings are kept.
Type: filesandordirs; Name: "{localappdata}\StreamScope\libvlc"
Type: filesandordirs; Name: "{localappdata}\StreamScope\ffmpeg"
Type: filesandordirs; Name: "{localappdata}\StreamScope\srt"
Type: filesandordirs; Name: "{localappdata}\StreamScope\update"
Type: filesandordirs; Name: "{localappdata}\StreamScope\WebView2"

[Code]
function GuideExists: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\StreamScope Guide.html'));
end;

{ The WebRTC (WHEP) and browser HLS engines need the Microsoft Edge WebView2 Runtime. Windows 11 and current
  Windows 10 have it; on the rare PC without it, offer the download page instead of failing later. }
function WebView2Installed: Boolean;
var
  v: String;
begin
  Result :=
    (RegQueryStringValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', v) and (v <> '') and (v <> '0.0.0.0')) or
    (RegQueryStringValue(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', v) and (v <> '') and (v <> '0.0.0.0')) or
    (RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', v) and (v <> '') and (v <> '0.0.0.0'));
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  code: Integer;
begin
  if (CurStep = ssPostInstall) and (not WizardSilent) and (not WebView2Installed) then
    if MsgBox('StreamScope plays WebRTC (WHEP) and browser-engine HLS streams with the Microsoft Edge WebView2 Runtime, '
      + 'which isn''t installed on this PC.' + #13#10#13#10
      + 'Open Microsoft''s download page now? (Everything else works without it.)', mbConfirmation, MB_YESNO) = IDYES then
      ShellExec('open', 'https://developer.microsoft.com/microsoft-edge/webview2/#download', '', '', SW_SHOWNORMAL, ewNoWait, code);
end;
