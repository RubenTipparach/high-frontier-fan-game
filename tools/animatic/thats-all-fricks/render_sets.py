# Pre-rendered sets for "That's All, Fricks!" (Cycles, CPU).
# A 90s sitcom house: the exterior establishing shot, the living room (the
# three-wall sitcom set, but enclosed: a fourth wall and a ceiling behind the
# camera, lit only by the room's own lamps and the window), and the same room
# after Doug's station wagon comes through the back wall.
# Run: tools/animatic/.cache/venv/bin/python render_sets.py [jobs] OUTDIR
# jobs: comma list of exterior,living,wreck (default: all). Also writes
# OUTDIR/marks.json: key points of each set in plate units (320 x 180), so the
# puppets in anim.js stand on the floor and sit on the couch.
import bpy, bmesh, json, math, os, random, sys
from mathutils import Vector
from bpy_extras.object_utils import world_to_camera_view

OUT = sys.argv[-1]
JOBS = sys.argv[-2].split(',') if len(sys.argv) > 2 and not sys.argv[-2].endswith('.py') else ['exterior', 'living', 'wreck']
os.makedirs(OUT, exist_ok=True)
W, H = 1920, 1080
MARKS = {}

def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    sc.cycles.device = 'CPU'
    sc.cycles.samples = int(os.environ.get('SAMPLES', 48))
    sc.cycles.use_denoising = True
    sc.cycles.max_bounces = 6
    sc.render.resolution_x, sc.render.resolution_y = W, H
    sc.render.image_settings.file_format = 'JPEG'
    sc.render.image_settings.quality = 86
    sc.view_settings.view_transform = 'AgX'
    sc.view_settings.look = 'AgX - Medium High Contrast'
    sc.view_settings.exposure = -0.7
    w = bpy.data.worlds.new('dark'); sc.world = w; w.use_nodes = True
    w.node_tree.nodes['Background'].inputs['Strength'].default_value = 0.0
    return sc

def mat(name, color, rough=0.5, metal=0.0, emit=None, strength=1.0, alpha=1.0):
    m = bpy.data.materials.new(name); m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (*color, 1)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = metal
    if emit:
        b.inputs['Emission Color'].default_value = (*emit, 1)
        b.inputs['Emission Strength'].default_value = strength
    if alpha < 1: b.inputs['Alpha'].default_value = alpha
    return m

def tex_mat(name, kind, c1, c2, scale, rough=0.6, coord='Object', bump=0.0, **kw):
    # a procedural pattern between two colours: 'stripes' (wallpaper / siding),
    # 'planks' (floorboards, brick texture), 'noise' (carpet, grass, plaster)
    m = bpy.data.materials.new(name); m.use_nodes = True; nt = m.node_tree
    b = nt.nodes['Principled BSDF']; tc = nt.nodes.new('ShaderNodeTexCoord')
    if kind == 'planks':
        t = nt.nodes.new('ShaderNodeTexBrick')
        t.inputs['Color1'].default_value = (*c1, 1); t.inputs['Color2'].default_value = (*c2, 1)
        t.inputs['Mortar'].default_value = (*[c * 0.55 for c in c2], 1)
        t.inputs['Scale'].default_value = scale; t.inputs['Mortar Size'].default_value = 0.008
        t.inputs['Brick Width'].default_value = kw.get('bw', 2.6); t.inputs['Row Height'].default_value = kw.get('rh', 0.3)
        nt.links.new(tc.outputs[coord], t.inputs['Vector']); col = t.outputs['Color']; fac = t.outputs['Fac']
    else:
        if kind == 'stripes':
            t = nt.nodes.new('ShaderNodeTexWave'); t.wave_type = 'BANDS'; t.bands_direction = kw.get('axis', 'X')
            t.wave_profile = kw.get('profile', 'SIN')
            t.inputs['Scale'].default_value = scale; t.inputs['Distortion'].default_value = 0
        else:
            t = nt.nodes.new('ShaderNodeTexNoise'); t.inputs['Scale'].default_value = scale; t.inputs['Detail'].default_value = 6
        nt.links.new(tc.outputs[coord], t.inputs['Vector'])
        r = nt.nodes.new('ShaderNodeValToRGB')
        r.color_ramp.elements[0].color = (*c1, 1); r.color_ramp.elements[1].color = (*c2, 1)
        if kind == 'stripes': r.color_ramp.elements[0].position = 0.45; r.color_ramp.elements[1].position = 0.55
        nt.links.new(t.outputs['Fac'], r.inputs['Fac']); col = r.outputs['Color']; fac = t.outputs['Fac']
    nt.links.new(col, b.inputs['Base Color'])
    if bump:
        bp = nt.nodes.new('ShaderNodeBump'); bp.inputs['Strength'].default_value = bump
        nt.links.new(fac, bp.inputs['Height']); nt.links.new(bp.outputs['Normal'], b.inputs['Normal'])
    b.inputs['Roughness'].default_value = rough
    return m

def box(name, loc, size, m, bevel=0.015, rot=(0, 0, 0)):
    bpy.ops.mesh.primitive_cube_add(location=loc, rotation=rot)
    o = bpy.context.object; o.name = name
    o.scale = (size[0] / 2, size[1] / 2, size[2] / 2)
    bpy.ops.object.transform_apply(scale=True)
    o.data.materials.append(m)
    if bevel:
        bv = o.modifiers.new('bev', 'BEVEL'); bv.width = bevel; bv.segments = 2
    return o

def cyl(name, loc, r, depth, m, rot=(0, 0, 0), verts=32):
    bpy.ops.mesh.primitive_cylinder_add(vertices=verts, radius=r, depth=depth, location=loc, rotation=rot)
    o = bpy.context.object; o.name = name; o.data.materials.append(m); bpy.ops.object.shade_smooth(); return o

def ball(name, loc, r, m, scale=(1, 1, 1)):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=r, location=loc, segments=32, ring_count=16)
    o = bpy.context.object; o.name = name; o.scale = scale; o.data.materials.append(m); bpy.ops.object.shade_smooth(); return o

def cut(o, cutter):
    # boolean difference, then hide the cutter
    md = o.modifiers.new('cut', 'BOOLEAN'); md.operation = 'DIFFERENCE'; md.object = cutter; md.solver = 'EXACT'
    cutter.hide_render = True; cutter.hide_viewport = True

def backing(x, y, z, w, h, img='window-view.png'):
    # a flat painted backing: a plane facing the camera with an image as pure emission
    bpy.ops.mesh.primitive_plane_add(size=1, location=(x, y, z), rotation=(math.radians(90), 0, 0))
    o = bpy.context.object; o.scale = (w, h, 1)
    m = bpy.data.materials.new('backing'); m.use_nodes = True; nt = m.node_tree
    nt.nodes.remove(nt.nodes['Principled BSDF'])
    t = nt.nodes.new('ShaderNodeTexImage'); t.image = bpy.data.images.load(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'art', img))
    em = nt.nodes.new('ShaderNodeEmission'); em.inputs['Strength'].default_value = 1.6
    nt.links.new(t.outputs['Color'], em.inputs['Color'])
    nt.links.new(em.outputs['Emission'], nt.nodes['Material Output'].inputs['Surface'])
    o.data.materials.append(m)
    return o

def frame(name, x, y, z, ow, oh, iw, ih, depth, m):
    # a rectangle with a rectangular hole (outer ow x oh, inner iw x ih), extruded
    # `depth` into the wall from y; faces the camera
    import bmesh
    bm = bmesh.new()
    vs = []
    for (w, h) in ((ow, oh), (iw, ih)):
        vs.append([bm.verts.new((sx * w / 2, 0, sz * h / 2)) for sx, sz in ((-1, -1), (1, -1), (1, 1), (-1, 1))])
    o_, i_ = vs
    for k in range(4):
        bm.faces.new((o_[k], o_[(k + 1) % 4], i_[(k + 1) % 4], i_[k]))
    geom = bmesh.ops.extrude_face_region(bm, geom=list(bm.faces))['geom']
    bmesh.ops.translate(bm, vec=(0, depth, 0), verts=[g for g in geom if isinstance(g, bmesh.types.BMVert)])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(name); bm.to_mesh(me); bm.free()
    o = bpy.data.objects.new(name, me); bpy.context.collection.objects.link(o)
    o.location = (x, y, z); me.materials.append(m)
    return o

def area(loc, size, energy, color=(1, 0.86, 0.68), rot=(0, 0, 0), shape='RECTANGLE', sy=None):
    bpy.ops.object.light_add(type='AREA', location=loc, rotation=rot)
    l = bpy.context.object; l.data.energy = energy; l.data.color = color
    l.data.shape = shape; l.data.size = size
    if sy: l.data.size_y = sy
    return l

def point(loc, energy, r=0.08, color=(1, 0.8, 0.55)):
    bpy.ops.object.light_add(type='POINT', location=loc)
    l = bpy.context.object; l.data.energy = energy; l.data.color = color; l.data.shadow_soft_size = r; return l

def camera(loc, target, lens=32):
    bpy.ops.object.camera_add(location=loc)
    c = bpy.context.object; c.data.lens = lens
    c.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
    bpy.context.scene.camera = c; return c

def mark(set_, name, p):
    # a world point to plate units (320 x 180, y down)
    bpy.context.view_layer.update()
    sc = bpy.context.scene; v = world_to_camera_view(sc, sc.camera, Vector(p))
    MARKS.setdefault(set_, {})[name] = [round(v.x * 320, 1), round((1 - v.y) * 180, 1)]

def render(name):
    if os.environ.get('MARKS_ONLY'): return
    bpy.context.scene.render.filepath = os.path.join(OUT, name + '.jpg')
    bpy.ops.render.render(write_still=True); print('rendered', name)

# ---------------------------------------------------------------------------------
# The living room. x across (camera left -), y away from the camera, z up.
# Back wall y = 5, side walls x = +-4.2, ceiling 2.75; the fourth wall at y = -7.
XL, XR, YB, YF, ZC = -4.2, 4.2, 5.0, -7.0, 2.75
DOOR_X, COUCH_X, HATCH_X = -3.05, 1.75, -1.6
# the stairs run along the back wall behind the sofa (owner: "usually in house sets
# the stairs just run behind the sofa", 30-37 degrees, "stairs should go to right
# side"): bottom step on the left in open floor, up to the right into a stairwell
# in the ceiling, at 35 degrees. The couch sits right and forward of the bottom
# step so there is a clear walkway to it ("barely any room to walk up the stairs").
STAIR_ANGLE = math.radians(35)
STAIR_XB = -0.4                                # the bottom step (left)
STAIR_XT = STAIR_XB + ZC / math.tan(STAIR_ANGLE)   # where the flight meets the ceiling
STAIR_W = 1.0                                   # depth from the back wall

def living(wreck=False):
    sc = reset()
    random.seed(4)
    paper = tex_mat('wallpaper', 'stripes', (0.46, 0.55, 0.42), (0.40, 0.48, 0.36), 6.0, 0.8, axis='X')
    wains = tex_mat('wainscot', 'planks', (0.34, 0.2, 0.12), (0.3, 0.18, 0.1), 3.0, 0.45, bw=0.25, rh=2.0, bump=0.2)
    trim = mat('trim', (0.92, 0.88, 0.8), 0.4)
    floor = tex_mat('floor', 'planks', (0.42, 0.25, 0.13), (0.36, 0.21, 0.1), 1.6, 0.35, bump=0.1)
    ceil = mat('ceiling', (0.86, 0.83, 0.78), 0.9)
    # shell (thick boxes so the light stays in)
    fl = box('floor', (0, -1, -0.05), (XR - XL + 0.4, YB - YF + 0.4, 0.1), floor, 0)
    cl = box('ceiling', (0, -1, ZC + 0.05), (XR - XL + 0.4, YB - YF + 0.4, 0.1), ceil, 0)
    cut(cl, box('well', (STAIR_XT - 1.1, YB - STAIR_W / 2, ZC), (2.2, STAIR_W + 0.1, 0.4), ceil, 0))
    box('upstairs', ((STAIR_XT - 1.1), YB - STAIR_W / 2, 3.9), (2.6, STAIR_W + 0.4, 0.1), ceil, 0)
    point((STAIR_XT - 0.8, YB - 0.5, 3.4), 25, 0.2)
    back = box('back', (0, YB + 0.1, 2.4), (XR - XL + 0.4, 0.2, 5.0), paper, 0)   # runs up past the stairwell
    box('front', (0, YF - 0.1, ZC / 2), (XR - XL + 0.4, 0.2, ZC + 0.2), paper, 0)
    left = box('left', (XL - 0.1, -1, ZC / 2), (0.2, YB - YF + 0.4, ZC + 0.2), paper, 0)
    box('right', (XR + 0.1, -1, ZC / 2), (0.2, YB - YF + 0.4, ZC + 0.2), paper, 0)
    # wainscot + chair rail + skirting on the three walls the camera sees
    for nm, loc, size in (('wb', (0, YB - 0.02, 0.45), (XR - XL, 0.04, 0.9)), ('wl', (XL + 0.02, 0, 0.45), (0.04, 10, 0.9)),
                          ('wr', (XR - 0.02, 0, 0.45), (0.04, 10, 0.9))):
        box(nm, loc, size, wains, 0)
    for nm, loc, size in (('rb', (0, YB - 0.05, 0.92), (XR - XL, 0.07, 0.06)), ('rl', (XL + 0.05, 0, 0.92), (0.07, 10, 0.06)),
                          ('rr', (XR - 0.05, 0, 0.92), (0.07, 10, 0.06)), ('cb', (0, YB - 0.05, ZC - 0.06), (XR - XL, 0.1, 0.12)),
                          ('cl', (XL + 0.05, 0, ZC - 0.06), (0.1, 10, 0.12)), ('cr', (XR - 0.05, 0, ZC - 0.06), (0.1, 10, 0.12))):
        box(nm, loc, size, trim, 0.01)
    # front door (back wall, left): six-panel door in a white frame, brass knob
    doorm = mat('door', (0.45, 0.24, 0.12), 0.45)
    box('doorframe', (DOOR_X, YB - 0.04, 1.1), (1.2, 0.08, 2.3), trim)
    box('door', (DOOR_X, YB - 0.09, 1.05), (0.98, 0.06, 2.1), doorm)
    for r in range(3):
        for c in (-1, 1):
            box(f'dp{r}{c}', (DOOR_X + c * 0.22, YB - 0.125, 0.45 + r * 0.62), (0.34, 0.02, 0.5 if r < 2 else 0.42), doorm, 0.01)
    ball('knob', (DOOR_X + 0.38, YB - 0.16, 1.0), 0.04, mat('brass', (0.85, 0.62, 0.25), 0.25, 1.0))
    # window on the left wall: bright day outside, sheer curtains, a valance
    win_c = box('wincut', (XL - 0.1, 1.6, 1.55), (0.6, 1.5, 1.2), trim, 0)
    cut(left, win_c)
    box('sky', (XL - 0.6, 1.6, 1.55), (0.05, 6.0, 4.0), mat('outside', (0.6, 0.8, 0.95), emit=(0.62, 0.82, 1.0), strength=2.2), 0)
    for k in (-1, 1): box(f'mull{k}', (XL - 0.05, 1.6, 1.55 + k * 0.0), (0.05, 0.04 if k > 0 else 1.5, 1.2 if k > 0 else 0.04), trim, 0)
    box('sill', (XL + 0.08, 1.6, 0.92), (0.2, 1.7, 0.05), trim, 0)
    curt = mat('curtain', (0.7, 0.2, 0.22), 0.9)
    for k in (-1, 1): box(f'curt{k}', (XL + 0.12, 1.6 + k * 0.92, 1.45), (0.08, 0.4, 2.0), curt, 0.03)
    box('valance', (XL + 0.14, 1.6, 2.35), (0.1, 2.3, 0.3), curt, 0.03)
    # front window: a real opening in the back wall onto the street (owner: "its just
    # a lighter wall lol, please make it go outside"). Trimmed jambs show the wall's
    # depth; outside are a lawn, a picket fence, a tree and the neighbour's house
    # under an open sky, lit by their own daylight. Doug's wagon comes in this way.
    hc = box('hatchcut', (HATCH_X, YB + 0.1, 1.5), (1.3, 0.5, 1.0), trim, 0)
    cut(back, hc)
    if not wreck:
        # the window: frames made the simple way (owner: "you just make a frame and
        # extrude") - a rectangle with a rectangular hole, extruded into one solid
        W2, Z0, Z1, CW = 0.65, 1.0, 2.0, 0.12
        frame('hliner', HATCH_X, YB - 0.03, (Z0 + Z1) / 2, 2 * W2, Z1 - Z0, 2 * W2 - 0.1, Z1 - Z0 - 0.1, 0.27, trim)
        frame('hcasing', HATCH_X, YB - 0.04, (Z0 + Z1) / 2, 2 * W2 + 2 * CW, Z1 - Z0 + 2 * CW, 2 * W2, Z1 - Z0, 0.03, trim)
        frame('hsash', HATCH_X, YB + 0.1, (Z0 + Z1) / 2, 2 * W2 - 0.1, Z1 - Z0 - 0.1, 2 * W2 - 0.18, Z1 - Z0 - 0.18, 0.04, trim)
        box('hmeet', (HATCH_X, YB + 0.12, (Z0 + Z1) / 2), (2 * W2 - 0.19, 0.03, 0.04), trim, 0)
        box('hatchsill', (HATCH_X, YB - 0.07, Z0 - CW - 0.02), (2 * W2 + 2 * CW + 0.1, 0.12, 0.04), trim, 0.004)
        for k in (-1, 1):
            box(f'hcurt{k}', (HATCH_X + k * (W2 + CW + 0.12), YB - 0.12, 1.5), (0.2, 0.06, 1.15), mat('curtain2', (0.7, 0.2, 0.22), 0.9), 0.02)
        box('hval', (HATCH_X, YB - 0.14, Z1 + CW + 0.14), (2 * W2 + 2 * CW + 0.5, 0.1, 0.2), mat('curtain3', (0.7, 0.2, 0.22), 0.9), 0.02)
    # outside: ONE flat backdrop card painted from art/window-view.svg (owner: "just
    # make a simple svg", "render it to texture and use that"), glowing on its own
    # so it stays flat and bright like a sitcom set's painted backing
    # sized so the window frames the whole picture (clouds, trees, rooftops); the
    # wreck's bigger hole gets a bigger card
    if wreck: backing(HATCH_X - 0.6, YB + 3, 1.2, 7.4, 3.7)
    else: backing(HATCH_X - 0.75, YB + 3, 1.54, 3.9, 1.95)
    # the stairs: a closed flight against the back wall (wainscot underneath),
    # white treads, a banister with balusters on the room side, a newel at the bottom
    wood = mat('stairwood', (0.4, 0.22, 0.11), 0.4)
    n = 14; rise = ZC / n; run = rise / math.tan(STAIR_ANGLE); yc = YB - STAIR_W / 2
    for k in range(n):
        x = STAIR_XB + (k + 0.5) * run; top = (k + 1) * rise
        box(f'step{k}', (x, yc, top / 2), (run + 0.01, STAIR_W, top), wains, 0)
        box(f'tread{k}', (x, yc, top + 0.012), (run + 0.03, STAIR_W, 0.03), trim, 0.005)
    ln = math.hypot(STAIR_XB - STAIR_XT, ZC)
    box('stringer', ((STAIR_XB + STAIR_XT) / 2, YB - STAIR_W - 0.02, ZC / 2 - 0.12), (ln + 0.2, 0.05, 0.28), trim, 0.005, rot=(0, -STAIR_ANGLE, 0))
    rail_h = 0.95; ry = YB - STAIR_W + 0.04
    rail0 = Vector((STAIR_XB - 0.15, ry, rail_h)); rail1 = Vector((STAIR_XT + 0.2, ry, ZC + rail_h + 0.14))
    rl = (rail1 - rail0).length
    box('rail', (rail0 + rail1) / 2, (rl, 0.08, 0.07), wood, 0.02, rot=(0, -math.atan2(rail1.z - rail0.z, rail1.x - rail0.x), 0))
    box('newel', (rail0.x, ry, 0.55), (0.14, 0.14, 1.1), wood, 0.02)
    ball('newelcap', (rail0.x, ry, 1.14), 0.09, wood)
    for k in range(1, n):
        x = STAIR_XB + (k + 0.5) * run; z0 = (k + 1) * rise
        zr = rail0.z + (x - rail0.x) * (rail1.z - rail0.z) / (rail1.x - rail0.x)
        cyl(f'bal{k}', (x, ry, (z0 + zr) / 2), 0.018, zr - z0, trim)
    # the couch, facing the camera: 90s floral-ish mauve, three seat cushions
    fab = tex_mat('couchfab', 'noise', (0.36, 0.08, 0.1), (0.48, 0.13, 0.14), 9.0, 0.95, bump=0.15)
    cush = tex_mat('cushion', 'noise', (0.42, 0.1, 0.12), (0.55, 0.17, 0.17), 9.0, 0.95, bump=0.15)
    couch = []
    cy = YB - STAIR_W - 1.0           # in front of the stairs, a walkway behind
    couch.append(box('cbase', (COUCH_X, cy, 0.24), (2.5, 0.95, 0.38), fab, 0.05))
    couch.append(box('cback', (COUCH_X, cy + 0.38, 0.65), (2.5, 0.25, 0.8), fab, 0.08))
    for s in (-1, 1): couch.append(box(f'carm{s}', (COUCH_X + s * 1.15, cy - 0.02, 0.5), (0.24, 0.98, 0.55), fab, 0.08))
    for k in range(3):
        couch.append(box(f'cs{k}', (COUCH_X - 0.68 + k * 0.68, cy - 0.06, 0.5), (0.66, 0.78, 0.17), cush, 0.06))
        couch.append(box(f'cb{k}', (COUCH_X - 0.68 + k * 0.68, cy + 0.2, 0.82), (0.64, 0.17, 0.52), cush, 0.07))
    # over the couch: a framed seascape; side table with a lamp; a floor lamp
    box('frame', (COUCH_X + 1.1, YB - STAIR_W - 0.08, 1.3), (0.8, 0.04, 0.52), mat('gilt', (0.7, 0.52, 0.22), 0.35, 0.8))
    sea = tex_mat('sea', 'stripes', (0.2, 0.42, 0.6), (0.75, 0.82, 0.88), 2.0, 0.6, axis='Z')
    box('painting', (COUCH_X + 1.1, YB - STAIR_W - 0.105, 1.3), (0.7, 0.02, 0.42), sea, 0)
    shade = mat('shade', (0.95, 0.88, 0.7), 0.8, emit=(1, 0.8, 0.5), strength=3.0)
    tbl = mat('endtable', (0.36, 0.2, 0.1), 0.4)
    box('endtable', (COUCH_X + 1.55, cy, 0.3), (0.55, 0.55, 0.6), tbl)
    cyl('tlbase', (COUCH_X + 1.55, cy, 0.78), 0.1, 0.35, mat('ceramic', (0.3, 0.45, 0.42), 0.3), verts=24)
    tlshade = cyl('tlshade', (COUCH_X + 1.55, cy, 1.07), 0.2, 0.28, shade, verts=24)
    point((COUCH_X + 1.55, cy, 1.05), 60)
    flamp = [cyl('flpole', (COUCH_X + 2.15, cy, 0.8), 0.02, 1.6, mat('chrome', (0.8, 0.8, 0.8), 0.2, 1.0)),
             cyl('flbase', (COUCH_X + 2.15, cy, 0.02), 0.18, 0.04, mat('chrome2', (0.7, 0.7, 0.7), 0.3, 1.0)),
             cyl('flshade', (COUCH_X + 2.15, cy, 1.65), 0.24, 0.3, shade, verts=24)]
    fl_light = point((COUCH_X + 2.15, cy, 1.6), 70)
    # rug, a plant by the door, a coat hook
    rug = tex_mat('rug', 'stripes', (0.18, 0.22, 0.4), (0.62, 0.45, 0.22), 3.0, 0.95, axis='Y', profile='SAW')
    box('rug', (COUCH_X - 0.4, 1.4, 0.005), (4.2, 2.4, 0.01), rug, 0)
    cyl('pot', (DOOR_X - 0.85, YB - 0.4, 0.2), 0.17, 0.4, mat('pot', (0.6, 0.3, 0.18), 0.6))
    for k in range(7):
        ball(f'leaf{k}', (DOOR_X - 0.85 + random.uniform(-0.1, 0.1), YB - 0.4 + random.uniform(-0.15, 0.15), 0.6 + random.uniform(0, 0.55)),
             0.14, mat(f'leaf{k}', (0.12, 0.34 + random.uniform(-0.05, 0.08), 0.12), 0.6), (1, 1, 1.6))
    # ceiling lights: two flush domes, and soft light from the room behind the camera
    glow = mat('dome', (1, 0.95, 0.85), 0.5, emit=(1, 0.9, 0.75), strength=6)
    for x in (-1.7, 1.7):
        ball(f'dome{x}', (x, 1.6, ZC - 0.02), 0.22, glow, (1, 1, 0.35))
        area((x, 1.6, ZC - 0.1), 0.6, 260, (1, 0.88, 0.72), rot=(0, 0, 0))
    area((0, -3.5, ZC - 0.1), 3.0, 650, (1, 0.9, 0.78), sy=2.0)        # the front of the room
    area((0, -5.5, 1.6), 4.0, 320, (1, 0.9, 0.78), rot=(math.radians(90), 0, 0), sy=1.6)   # the lamp-lit wall behind
    sun_spill = area((XL + 0.6, 1.6, 1.55), 1.2, 90, (0.75, 0.85, 1.0), rot=(0, math.radians(90), 0), sy=1.0)   # daylight from the window

    if wreck:
        # Doug's station wagon through the back wall, left of the couch
        hx, hw = HATCH_X, 2.2
        holes = []
        for k in range(6):
            holes.append(box(f'hole{k}', (hx + random.uniform(-0.6, 0.6), YB + 0.1, random.uniform(0.4, 1.4)),
                             (random.uniform(0.9, 1.5), 0.8, random.uniform(0.9, 1.4)), trim, 0, rot=(0, random.uniform(-0.5, 0.5), 0)))
        holes.append(box('holecore', (hx, YB + 0.1, 0.8), (hw, 0.8, 1.75), trim, 0))
        for h in holes: cut(back, h)
        # outside: the front yard in daylight
        area((hx, YB + 1.2, 1.2), 2.0, 260, (0.85, 0.92, 1.0), rot=(math.radians(-90), 0, 0))
        # the wagon: body, hood, windscreen, wood-panel flanks, headlights still on
        car = mat('carpaint', (0.55, 0.62, 0.66), 0.3, 0.4)
        woodp = tex_mat('woodpanel', 'stripes', (0.42, 0.24, 0.1), (0.5, 0.3, 0.13), 14.0, 0.4, axis='Z')
        glass = mat('glass', (0.1, 0.14, 0.18), 0.05)
        yaw = math.radians(-12)
        parts = []
        cx, cyy = hx + 0.1, YB - 0.6
        def cpart(nm, dx, dy, dz, size, m, bev=0.06):
            p = box(nm, (cx + dx, cyy + dy, dz), size, m, bev); parts.append(p); return p
        cpart('body', 0, 0.9, 0.62, (1.85, 3.6, 0.62), car)
        cpart('hood', 0, -0.55, 0.96, (1.8, 1.2, 0.08), car)
        cpart('cabin', 0, 1.65, 1.25, (1.7, 2.2, 0.62), car, 0.1)
        cpart('wind', 0, 0.48, 1.22, (1.62, 0.05, 0.5), glass, 0.01).rotation_euler = (math.radians(-35), 0, 0)
        for s in (-1, 1): cpart(f'flank{s}', s * 0.93, 1.3, 0.62, (0.03, 2.8, 0.38), woodp, 0.01)
        cpart('bumper', 0, -0.95, 0.4, (1.95, 0.15, 0.18), mat('chrome3', (0.8, 0.8, 0.82), 0.2, 1.0), 0.04)
        cpart('grille', 0, -0.92, 0.66, (1.0, 0.05, 0.22), mat('grille', (0.12, 0.12, 0.12), 0.5), 0.01)
        hl = mat('headlight', (1, 1, 0.9), 0.2, emit=(1, 0.95, 0.8), strength=12)
        for s in (-1, 1): cpart(f'hl{s}', s * 0.7, -0.93, 0.66, (0.32, 0.05, 0.16), hl, 0.02)
        tyre = mat('tyre', (0.05, 0.05, 0.05), 0.8)
        for s in (-1, 1):
            w = cyl(f'wheel{s}', (cx + s * 0.88, cyy + 0.1, 0.34), 0.34, 0.24, tyre, rot=(0, math.radians(90), 0)); parts.append(w)
        # pivot the whole car about its hole centre
        piv = Vector((hx, YB, 0))
        for p in parts:
            v = p.location - piv; p.location = piv + Vector((v.x * math.cos(yaw) - v.y * math.sin(yaw), v.x * math.sin(yaw) + v.y * math.cos(yaw), v.z))
            p.rotation_euler.z += yaw
        for s in (-1, 1): point((hx + s * 0.6, YB - 1.6, 0.66), 40, 0.1, (1, 0.95, 0.85))
        # rubble and plaster on the floor, a cloud of dust
        plaster = mat('plaster', (0.82, 0.76, 0.66), 0.9); brick = mat('studs', (0.55, 0.38, 0.22), 0.8)
        for k in range(70):
            m = plaster if k % 3 else brick
            s = random.uniform(0.05, 0.28)
            box(f'rub{k}', (hx + random.gauss(0, 1.3), YB - random.uniform(0.1, 2.6), s / 3),
                (s, s * random.uniform(0.6, 1.4), s * random.uniform(0.3, 0.7)), m, 0.01,
                rot=(random.uniform(-0.4, 0.4), random.uniform(-0.4, 0.4), random.uniform(0, 3)))
        for k in range(5):   # splintered studs sticking out of the hole
            box(f'stud{k}', (hx + random.uniform(-1.2, 1.2), YB - 0.1, random.uniform(0.3, 1.8)), (0.07, 0.6, 0.05), brick, 0.005,
                rot=(random.uniform(-0.6, 0.6), random.uniform(-0.8, 0.8), random.uniform(-0.4, 0.4)))
        bpy.ops.mesh.primitive_cube_add(location=(hx, YB - 1.5, 1.2)); dust = bpy.context.object
        dust.scale = (3.0, 2.2, 1.2)
        dm = bpy.data.materials.new('dust'); dm.use_nodes = True; nt = dm.node_tree
        nt.nodes.remove(nt.nodes['Principled BSDF'])
        vol = nt.nodes.new('ShaderNodeVolumePrincipled'); vol.inputs['Color'].default_value = (0.85, 0.8, 0.7, 1)
        vol.inputs['Density'].default_value = 0.07
        nt.links.new(vol.outputs['Volume'], nt.nodes['Material Output'].inputs['Volume']); dust.data.materials.append(dm)
        # the couch flipped onto its back, shoved right; the floor lamp knocked down; painting crooked
        # The pieces' geometry is baked in world space, so move them by matrix.
        from mathutils import Matrix
        # knocked up onto its end, leaning: tipped about the right arm's bottom edge so
        # the cushions still face the camera (on its back it showed only its underside)
        src = Matrix.Translation((-(COUCH_X + 1.27), -cy, 0))
        dst = Matrix.Translation((COUCH_X + 0.1, cy - 0.25, 0))
        M = dst @ Matrix.Rotation(math.radians(-10), 4, 'Z') @ Matrix.Rotation(math.radians(78), 4, 'Y') @ src
        for p in couch:
            p.matrix_world = M @ p.matrix_world
        for p in flamp:
            v = p.location - Vector((COUCH_X + 2.15, cy, 0))
            p.location = Vector((COUCH_X - 1.35 + v.z * 0.95, cy - 0.3 - v.z * 0.3, 0.2))
            p.rotation_euler = (0, math.radians(90), math.radians(18))
        fl_light.location = (COUCH_X - 1.35 + 1.6 * 0.95, cy - 0.3 - 1.6 * 0.3, 0.25)
        bpy.data.objects['frame'].rotation_euler.y = math.radians(14)
        bpy.data.objects['painting'].rotation_euler.y = math.radians(14)

    cam = camera((0.5, -3.3, 1.4), (0.5, YB, 1.2), 28)
    nm = 'wreck' if wreck else 'living'
    mark(nm, 'floor_front', (0.5, 1.2, 0)); mark(nm, 'floor_back', (0.5, 3.8, 0))
    mark(nm, 'door', (DOOR_X, YB - 0.2, 0)); mark(nm, 'door_top', (DOOR_X, YB - 0.2, 2.1))
    mark(nm, 'couch_seat', (COUCH_X, cy - 0.1, 0.58)); mark(nm, 'couch_l', (COUCH_X - 0.68, cy - 0.1, 0.58))
    mark(nm, 'couch_r', (COUCH_X + 0.68, cy - 0.1, 0.58)); mark(nm, 'couch_floor', (COUCH_X, cy - 0.6, 0))
    mark(nm, 'rail_bottom', tuple(rail0)); mark(nm, 'rail_top', tuple(rail1)); mark(nm, 'newel_floor', (rail0.x, ry, 0))
    mark(nm, 'hatch', (HATCH_X, YB, 1.0)); mark(nm, 'hole', (HATCH_X, YB - 1.6, 0))
    mark(nm, 'head_1m80', (0.5, 2.5, 1.8)); mark(nm, 'feet_2m5', (0.5, 2.5, 0))
    render(nm)

# ---------------------------------------------------------------------------------
def exterior():
    sc = reset()
    random.seed(9)
    w = sc.world; nt = w.node_tree
    sky = nt.nodes.new('ShaderNodeTexSky')
    try: sky.sky_type = 'NISHITA'
    except Exception: pass
    try:
        sky.sun_elevation = math.radians(38); sky.sun_rotation = math.radians(200)
    except Exception: pass
    nt.links.new(sky.outputs['Color'], nt.nodes['Background'].inputs['Color'])
    nt.nodes['Background'].inputs['Strength'].default_value = 0.35
    bpy.ops.object.light_add(type='SUN'); s = bpy.context.object; s.data.energy = 3.2; s.data.color = (1, 0.95, 0.86)
    s.rotation_euler = Vector((0.5, 0.8, -0.65)).to_track_quat('-Z', 'Y').to_euler(); s.data.angle = math.radians(3)
    grass = tex_mat('grass', 'noise', (0.16, 0.36, 0.1), (0.24, 0.48, 0.14), 18.0, 0.9, bump=0.3)
    box('lawn', (0, 10, -0.05), (80, 40, 0.1), grass, 0)
    asphalt = tex_mat('asphalt', 'noise', (0.18, 0.18, 0.19), (0.25, 0.25, 0.26), 40.0, 0.85)
    box('street', (0, -5.5, -0.03), (80, 6, 0.1), asphalt, 0)
    box('kerb', (0, -2.4, 0.02), (80, 0.25, 0.15), mat('kerb', (0.7, 0.7, 0.68), 0.8), 0)
    box('sidewalk', (0, -1.4, 0.0), (80, 1.8, 0.08), tex_mat('concrete', 'planks', (0.72, 0.71, 0.68), (0.68, 0.67, 0.64), 0.6, 0.8, bw=1.0, rh=1.0), 0)
    box('drive', (5.4, 4.5, 0.0), (3.4, 11, 0.08), mat('drive', (0.6, 0.6, 0.58), 0.8), 0)
    box('path', (-0.8, 3.5, 0.0), (1.2, 7, 0.08), mat('path', (0.66, 0.58, 0.5), 0.8), 0)
    # the house: two storeys, siding, white trim, a porch, gable roof
    siding = tex_mat('siding', 'stripes', (0.86, 0.82, 0.62), (0.78, 0.74, 0.55), 5.0, 0.7, axis='Z', profile='SAW', bump=0.3)
    trim = mat('trim', (0.95, 0.94, 0.9), 0.5)
    hx0, hx1, hy0, hy1, hz = -5.5, 3.5, 8.0, 15.0, 5.8
    box('house', ((hx0 + hx1) / 2, (hy0 + hy1) / 2, hz / 2), (hx1 - hx0, hy1 - hy0, hz), siding, 0.02)
    # gable roof (a prism)
    roof = mat('roof', (0.28, 0.2, 0.2), 0.8)
    me = bpy.data.meshes.new('roof'); bm = bmesh.new()
    ov = 0.5; rz = 3.0
    xs = (hx0 - ov, hx1 + ov); ys = (hy0 - ov, hy1 + ov)
    v = [bm.verts.new(p) for p in ((xs[0], ys[0], hz), (xs[1], ys[0], hz), (xs[1], (hy0 + hy1) / 2, hz + rz), (xs[0], (hy0 + hy1) / 2, hz + rz),
                                    (xs[0], ys[1], hz), (xs[1], ys[1], hz))]
    for f in ((0, 1, 2, 3), (3, 2, 5, 4), (0, 3, 4), (1, 5, 2), (0, 4, 5, 1)): bm.faces.new([v[i] for i in f])
    bm.to_mesh(me); bm.free(); ro = bpy.data.objects.new('roof', me); sc.collection.objects.link(ro); ro.data.materials.append(roof)
    so = ro.modifiers.new('sol', 'SOLIDIFY'); so.thickness = 0.15
    # windows (lit warm inside: someone's home), shutters
    winm = mat('win', (0.3, 0.35, 0.4), 0.05, emit=(1, 0.82, 0.55), strength=0.6)
    shut = mat('shutter', (0.15, 0.3, 0.22), 0.5)
    for (x, z) in ((-3.8, 1.6), (1.6, 1.6), (-3.8, 4.2), (-1.0, 4.2), (1.6, 4.2)):
        box(f'w{x}{z}', (x, hy0 - 0.02, z), (1.2, 0.06, 1.4), trim, 0.01)
        box(f'wg{x}{z}', (x, hy0 - 0.06, z), (1.0, 0.04, 1.2), winm, 0)
        box(f'wm{x}{z}', (x, hy0 - 0.09, z), (0.05, 0.02, 1.2), trim, 0)
        for s in (-1, 1): box(f'sh{x}{z}{s}', (x + s * 0.85, hy0 - 0.05, z), (0.42, 0.06, 1.45), shut, 0.01)
    box('fdoor', (-0.8, hy0 - 0.03, 1.1), (1.1, 0.06, 2.2), trim, 0.01)
    box('fdoor2', (-0.8, hy0 - 0.07, 1.05), (0.95, 0.05, 2.1), mat('reddoor', (0.5, 0.08, 0.08), 0.4), 0.01)
    # porch: deck, two columns, a little roof
    box('porch', (-0.8, hy0 - 1.1, 0.2), (3.6, 2.2, 0.4), trim, 0.02)
    for s in (-1, 1): cyl(f'col{s}', (-0.8 + s * 1.6, hy0 - 2.0, 1.45), 0.1, 2.5, trim)
    box('proof', (-0.8, hy0 - 1.15, 2.78), (4.0, 2.6, 0.16), roof, 0.02, rot=(math.radians(-8), 0, 0))
    box('steps', (-0.8, hy0 - 2.5, 0.1), (1.4, 0.8, 0.2), trim, 0.01)
    # garage on the right with a white door
    box('garage', (5.4, 11.5, 1.6), (3.6, 7, 3.2), siding, 0.02)
    box('gdoor', (5.4, 7.98, 1.2), (2.8, 0.05, 2.3), tex_mat('gdoor', 'stripes', (0.95, 0.95, 0.92), (0.82, 0.82, 0.8), 3.0, 0.5, axis='Z'), 0.01)
    box('groof', (5.4, 11.5, 3.3), (4.0, 7.4, 0.25), roof, 0.02)
    # the minivan in the drive
    van = mat('van', (0.28, 0.32, 0.5), 0.3, 0.4); glass = mat('glass', (0.06, 0.08, 0.1), 0.05)
    box('vanbody', (5.4, 4.0, 0.85), (1.9, 4.6, 1.1), van, 0.25)
    box('vantop', (5.4, 4.4, 1.6), (1.8, 3.4, 0.6), van, 0.2)
    box('vanwind', (5.4, 2.62, 1.5), (1.7, 0.05, 0.62), glass, 0.02, rot=(math.radians(-30), 0, 0))
    for s in (-1, 1): box(f'vanside{s}', (5.4 + s * 0.91, 4.4, 1.6), (0.02, 3.2, 0.45), glass, 0)
    tyre = mat('tyre', (0.05, 0.05, 0.05), 0.8)
    for s in (-1, 1):
        for yy in (2.6, 5.4): cyl(f'vt{s}{yy}', (5.4 + s * 0.9, yy, 0.36), 0.36, 0.22, tyre, rot=(0, math.radians(90), 0))
    # white picket fence along the sidewalk, a gate at the path
    pick = mat('picket', (0.97, 0.96, 0.92), 0.6)
    for x in [i * 0.3 for i in range(-40, 14)]:
        if -1.5 < x < -0.1 or 3.6 < x < 7.4: continue
        box(f'pk{x}', (x, -0.2, 0.5), (0.1, 0.04, 1.0), pick, 0.01)
        bpy.ops.mesh.primitive_cone_add(vertices=4, radius1=0.07, depth=0.1, location=(x, -0.2, 1.05), rotation=(0, 0, math.radians(45)))
        bpy.context.object.data.materials.append(pick)
    for z in (0.3, 0.75): box(f'fr{z}', (-6, -0.17, z), (40, 0.04, 0.07), pick, 0)
    # trees, hedges, a mailbox
    bark = mat('bark', (0.3, 0.2, 0.12), 0.9); leaf = tex_mat('leaves', 'noise', (0.12, 0.3, 0.1), (0.2, 0.42, 0.14), 6.0, 0.8, bump=0.6)
    for (x, y, h) in ((-9.5, 7, 4.5), (9.8, 9, 5.0), (-13, 13, 6)):
        cyl(f'tr{x}', (x, y, h / 2), 0.25, h, bark)
        for k in range(4): ball(f'cr{x}{k}', (x + random.uniform(-0.8, 0.8), y + random.uniform(-0.6, 0.6), h + random.uniform(-0.3, 0.8)), random.uniform(1.4, 2.0), leaf)
    for x in (-4.6, -2.8, 1.0, 2.6): ball(f'hedge{x}', (x, hy0 - 0.5, 0.45), 0.7, leaf, (1.3, 0.8, 0.75))
    cyl('mbpost', (2.4, -0.5, 0.55), 0.05, 1.1, mat('post', (0.4, 0.3, 0.2), 0.8))
    box('mailbox', (2.4, -0.5, 1.15), (0.25, 0.5, 0.25), mat('mbox', (0.2, 0.2, 0.22), 0.4, 0.6), 0.1)
    camera((-0.5, -9.0, 1.9), (0.2, 9.0, 3.4), 30)
    mark('exterior', 'door', (-0.8, hy0 - 0.1, 0)); mark('exterior', 'sky_logo', (-0.8, hy0, 8.0)); mark('exterior', 'lawn', (-0.8, 2.0, 0))
    render('exterior')

for j in JOBS:
    if j == 'exterior': exterior()
    if j == 'living': living(False)
    if j == 'wreck': living(True)
old = {}
mp = os.path.join(OUT, 'marks.json')
if os.path.exists(mp): old = json.load(open(mp))
old.update(MARKS)
json.dump(old, open(mp, 'w'), indent=1)
print(json.dumps(MARKS))
