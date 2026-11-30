# -*- mode: python ; coding: utf-8 -*-


a = Analysis(
    ['schedule_optimizer/GUI.py'],
    pathex=['schedule_optimizer'],
    binaries=[],
    datas=[('testDataForOptim', 'testDataForOptim')],
    hiddenimports=[],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='ScheduleOptimizer',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='ScheduleOptimizer',
)
app = BUNDLE(
    coll,
    name='ScheduleOptimizer.app',
    icon=None,
    bundle_identifier=None,
)
