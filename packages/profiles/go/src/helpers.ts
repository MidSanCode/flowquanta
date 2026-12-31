// The Go runtime uses ordered dictionaries for IR maps and JSON input. Native Go
// map iteration is deliberately unordered and cannot implement foreach by itself.
export const helpers = `type Values = map[string]any
type Host func(string, Values) any
type pair struct { key, value any }
type dict struct { keys []string; data Values }
func object(items ...pair) *dict {
    d := &dict{nil, Values{}}
    for _, p := range items { set(d,p.key,p.value) }; return d
}
func (d *dict) MarshalJSON() ([]byte,error) { return json.Marshal(d.data) }
func fields(v any) Values {
    switch x := v.(type) { case Values: return x; case *dict: return x.data }
    panic("Expected object")
}
func readJSON(dec *json.Decoder) any {
    token, err := dec.Token(); if err != nil { panic(err) }
    switch token {
    case json.Delim('{'):
        d := object()
        for dec.More() { k, err := dec.Token(); if err != nil { panic(err) }; set(d,k,readJSON(dec)) }
        if _,err := dec.Token(); err != nil { panic(err) }; return d
    case json.Delim('['):
        a := []any{}
        for dec.More() { a = append(a,readJSON(dec)) }
        if _,err := dec.Token(); err != nil { panic(err) }; return a
    default: return token
    }
}
func parse(s any) any {
    dec := json.NewDecoder(strings.NewReader(s.(string)))
    value := readJSON(dec); if _,err := dec.Token(); err != io.EOF { panic("Invalid JSON") }; return value
}
func entries(v any) []pair {
    var result []pair
    switch x := v.(type) {
    case *dict: for _,k := range x.keys { result = append(result,pair{k,x.data[k]}) }
    case []any: for i,item := range x { result = append(result,pair{float64(i),item}) }
    case string: for i,r := range []rune(x) { result = append(result,pair{float64(i),string(r)}) }
    default: panic("foreach expects a list, map or string.")
    }; return result
}
func index(k any, length int) int {
    n,err := strconv.Atoi(fmt.Sprint(k)); if err != nil || n < 0 || n >= length { panic("Index out of range") }; return n
}
func get(v,k any) any {
    switch x := v.(type) {
    case []any: if k == "length" { return float64(len(x)) }; return x[index(k,len(x))]
    case string: r := []rune(x); if k == "length" { return float64(len(r)) }; return string(r[index(k,len(r))])
    case nil: panic("Cannot read a field or index from null.")
    default: return fields(v)[k.(string)]
    }
}
func safeGet(v,k any) (result any) { defer func(){ recover() }(); return get(v,k) }
func set(v,k,value any) {
    switch x := v.(type) {
    case []any: x[index(k,len(x))] = value
    case *dict:
        key := k.(string); if _,ok := x.data[key]; !ok { x.keys = append(x.keys,key) }; x.data[key] = value
    default: fields(v)[k.(string)] = value
    }
}
func equal(a,b any) bool { return reflect.DeepEqual(a,b) }
func number(v any) float64 { return v.(float64) }
func truth(v any) bool { return v.(bool) }
func text(v any) string { return v.(string) }
func add(a,b any) any { if s,ok := a.(string); ok { return s+text(b) }; return number(a)+number(b) }
func divide(a,b any, op string) float64 {
    x,y := number(a),number(b)
    if op == "idiv" {
        if math.Trunc(x)!=x || math.Trunc(y)!=y { panic("Expected integer") }
        if y==0 { panic("Integer division by zero.") }; return math.Trunc(x/y)
    }
    if op == "%" { if y==0 { panic("Modulo by zero.") }; return math.Mod(x,y) }
    if y==0 { panic("Division by zero.") }; return x/y
}
func compare(a,b any) float64 { if s,ok := a.(string); ok { return float64(strings.Compare(s,text(b))) }; return number(a)-number(b) }
func coalesce(a,b any) any { if a==nil { return b }; return a }
func selectValue(c bool, yes,no func()any) any { if c { return yes() }; return no() }
func unwrap(out Values) any { if len(out)==1 { for _,v := range out { return v } }; return out }
func output(keys []string, value any) Values {
    if len(keys)==1 { return Values{keys[0]:value} }
    out := Values{}; for _,k := range keys { v,ok := fields(value)[k]; if !ok { panic("Missing output: "+k) }; out[k] = v }; return out
}
// Abrupt control transfers must cross try closures without being caught as errors.
type signal struct { kind string; value any }
func protect(body func()) (failure any) { defer func(){ failure = recover() }(); body(); return nil }
func attempt(body func(), handler func(any), final func()) {
    defer final()
    if failure := protect(body); failure != nil {
        if _,isSignal := failure.(signal); isSignal || handler==nil { panic(failure) }; handler(failure)
    }
}
func stop(body func()) bool {
    failure := protect(body); if failure==nil { return false }
    if s,ok := failure.(signal); ok { if s.kind=="continue" { return false }; if s.kind=="break" { return true } }; panic(failure)
}
func runFlow(keys []string, body func()) Values {
    failure := protect(body)
    if s,ok := failure.(signal); ok && s.kind=="return" { return output(keys,s.value) }
    if failure!=nil { panic(failure) }; if len(keys)>0 { panic("Missing return") }; return Values{}
}
func missingHost(kind string, _ Values) any { panic("Missing host: "+kind) }
`;
